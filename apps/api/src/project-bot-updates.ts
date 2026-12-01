import { applyBuyerRenewal, queueBuyerRenewal } from "./buyer-stars-renewal.js";
import { compensateInvite } from "./invite-compensation.js";
import { reconcileLateStarsCancellation } from "./late-stars-cancellation.js";
import { paidInvoiceChatIds } from "./paid-chat-checkout.js";
import { hasActiveInviteEntrantGrant } from "./invite-entry-entitlement.js";
import { randomUUID } from "node:crypto";
import { Bot, InlineKeyboard, type Context } from "grammy";
import { prisma } from "@subpilot/database";
type Transaction = Omit<typeof prisma, "$connect" | "$disconnect" | "$on" | "$use" | "$extends">;
import {
  evaluatePaymentEligibility,
  getAccessDeliveryFailureState,
  isTelegramInviteAlreadyRevoked,
  matchesTelegramStarsRefundReceipt
} from "@subpilot/payments";
import { enqueueProjectOwnerNotification, enqueueProjectOwnerNotificationUsing } from "./owner-notifications.js";
import { hasRequiredSubscriptionChatRights, isExplicitTelegramNonMemberError } from "./telegram-chat-access.js";
import { isPaymentFromProjectBot } from "./telegram-payment-origin.js";
import { getInvoiceDispatchState } from "./telegram-invoice-state.js";
import { getSubscriptionGrantChatIds, getSubscriptionGrantTelegramChatIds } from "./subscription-grant-persistence.js";
import { shouldQueueNewSubscriberNotification } from "./payment-event-notification.js";
import { shouldProcessTelegramUpdate } from "./telegram-update-order.js";
import { shouldActivateConnectedChat } from "./connected-chat-quota.js";
import { parseTelegramStarSubscriptionUpdate } from "./telegram-star-subscription-update.js";
import { classifyTelegramStarsPayment, isStarsAccessSuppressedByAdminRevocation } from "./telegram-star-payment-kind.js";
import { isSubscriptionAccessPermissionActive, PAID_RENEWAL_RESTORABLE_REVOCATION_REASON } from "./subscription-access-permission.js";
import { classifyTelegramMembershipDeparture } from "./telegram-membership-departure.js";
import { getAccessRevocationRetryState } from "./access-revocation-retry.js";
import { reconcileTelegramStarsRefundUsing } from "./telegram-stars-refund-reconciliation.js";
import type { SubscriptionAccessScopeLease } from "@subpilot/payments";
import {
  claimSubscriptionAccessScope,
  completeSubscriptionAccessScope,
  DEFAULT_SUBSCRIPTION_ACCESS_SCOPE_LEASE_TTL_MS,
  failSubscriptionAccessScope,
  lockSubscriptionAccessScope,
  lockSubscriptionAccessScopes,
  requestSubscriptionAccessReconciliation,
  renewSubscriptionAccessScopeLease
} from "@subpilot/payments";

type TelegramUpdate = Parameters<Bot["handleUpdate"]>[0];

const MAX_STARS_AMOUNT = 10_000;
const INVITE_LIFETIME_SECONDS = 24 * 60 * 60;

async function savedBuyerLocale(projectId: string, ctx: Context): Promise<"ru" | "en" | null> {
  if (!ctx.from) return null;
  const customer = await prisma.projectCustomer.findUnique({
    where: { projectId_telegramUserId: { projectId, telegramUserId: BigInt(ctx.from.id) } },
    select: { interfaceLocale: true }
  });
  const locale = customer?.interfaceLocale;
  return locale === "en" || locale === "ru" ? locale : null;
}

async function requirePrivateBuyerChat(projectId: string, ctx: Context): Promise<boolean> {
  if (ctx.chat?.type === "private") return true;

  const en = (await savedBuyerLocale(projectId, ctx)) === "en";
  const message = en ? "Open a private chat with this bot to view plans or get payment support." : "Откройте личный чат с этим ботом, чтобы просматривать тарифы и обращаться по вопросам оплаты.";
  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: message, show_alert: true }).catch(() => undefined);
  } else if (ctx.chat) {
    await ctx.reply(message).catch(() => undefined);
  }
  return false;
}

function getStarAmount(amount: { toString(): string }): number | null {
  const value = amount.toString();
  if (!/^\d{1,5}$/.test(value)) return null;

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_STARS_AMOUNT
    ? parsed
    : null;
}

async function createPurchaseInvoice(
  bot: Bot,
  projectId: string,
  projectBotId: string,
  ctx: Context,
  planId: string
): Promise<void> {
  if (!(await requirePrivateBuyerChat(projectId, ctx)) || !ctx.chat || !ctx.from) return;
  const en = (await savedBuyerLocale(projectId, ctx)) === "en";

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { status: true }
  });
  if (!project || project.status !== "ACTIVE") {
    await ctx.reply((en ? "This project is temporarily unavailable for new purchases." : "Этот проект временно недоступен для новых покупок."));
    return;
  }

  const plan = await prisma.creatorPlan.findFirst({
    where: { id: planId, projectId, status: "ACTIVE", chats: { some: { connectedChat: { isActive: true } }, none: { connectedChat: { type: "GROUP" } } } },
    include: {
      chats: {
        include: { connectedChat: true }
      }
    }
  });

  if (!plan) {
    await ctx.reply((en ? "Plan not found or currently unavailable." : "Тариф не найден или сейчас недоступен."));
    return;
  }

  const paymentEligibility = evaluatePaymentEligibility({
    provider: "TELEGRAM_STARS",
    productType: "TELEGRAM_CHANNEL_ACCESS",
    surface: "TELEGRAM_BOT",
    telegramTpaRelated: true
  });
  if (!paymentEligibility.allowed) {
    await ctx.reply(en ? "Payment for this plan is unavailable. Contact the project owner." : "Оплата этого тарифа сейчас недоступна: " + paymentEligibility.message);
    return;
  }

  if (plan.currency !== "XTR") {
    await ctx.reply((en ? "This plan is not configured for Telegram Stars payments. Contact the project owner." : "Этот тариф пока не настроен для оплаты в Telegram Stars. Обратитесь к владельцу проекта."));
    return;
  }

  const amountStars = getStarAmount(plan.price);
  if (amountStars === null) {
    await ctx.reply((en ? "This plan has an invalid Stars price. Ask the project owner to check its settings." : "У тарифа некорректная цена в Stars. Попросите владельца проверить настройки тарифа."));
    return;
  }

  const activeChats = plan.chats.filter((item) => item.connectedChat.isActive);
  if (activeChats.length === 0) {
    await ctx.reply((en ? "This plan has no active channels or groups for access delivery." : "У тарифа пока нет активных каналов или групп для выдачи доступа."));
    return;
  }

  const customer = await prisma.projectCustomer.upsert({
    where: {
      projectId_telegramUserId: {
        projectId,
        telegramUserId: BigInt(ctx.from.id)
      }
    },
    update: {
      username: ctx.from.username ?? null,
      firstName: ctx.from.first_name ?? null,
      lastName: ctx.from.last_name ?? null
    },
    create: {
      projectId,
      telegramUserId: BigInt(ctx.from.id),
      username: ctx.from.username ?? null,
      firstName: ctx.from.first_name ?? null,
      lastName: ctx.from.last_name ?? null
    }
  });

  const pending = await prisma.$transaction(async (tx) => {
    // Serialize checkout creation for this project/customer/plan. Without a
    // transaction-scoped lock, two fast /buy updates could both observe no active
    // subscription and create separate pending entitlements.
    await tx.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`subscription:${projectId}:${customer.id}:${plan.id}`}, 0))) AS acquired`;

    const now = new Date();
    const activeSubscription = await tx.subscription.findFirst({
      where: {
        projectId,
        customerId: customer.id,
        planId: plan.id,
        status: "ACTIVE",
        OR: [{ endsAt: null }, { endsAt: { gt: now } }]
      },
      orderBy: { endsAt: "desc" }
    });
    if (activeSubscription?.telegramStarInitialChargeId) {
      return {
        payment: null,
        subscription: activeSubscription,
        invoiceDispatchState: "RECURRING_ACTIVE" as const
      };
    }

    const pendingSubscription = activeSubscription ? null : await tx.subscription.findFirst({
      where: { projectId, customerId: customer.id, planId: plan.id, status: "PENDING" },
      orderBy: { createdAt: "desc" }
    });
    const subscription = activeSubscription ?? pendingSubscription ?? await tx.subscription.create({
      data: {
        projectId,
        customerId: customer.id,
        planId: plan.id,
        status: "PENDING"
      }
    });

    const existingPayments = await tx.payment.findMany({
      where: {
        projectId,
        customerId: customer.id,
        subscriptionId: subscription.id,
        provider: "TELEGRAM_STARS",
        status: { in: ["PENDING", "CANCELLED"] }
      },
      orderBy: { createdAt: "desc" }
    });
    const reusablePayment = existingPayments.find((candidate) => {
      const metadata = candidate.metadata && typeof candidate.metadata === "object" && !Array.isArray(candidate.metadata)
        ? candidate.metadata as Record<string, unknown>
        : {};
      return metadata.projectBotId === projectBotId &&
        (candidate.status === "PENDING" || getInvoiceDispatchState(metadata) !== "NOT_STARTED");
    });

    if (reusablePayment) {
      const metadata = reusablePayment.metadata && typeof reusablePayment.metadata === "object" &&
        !Array.isArray(reusablePayment.metadata)
        ? reusablePayment.metadata as Record<string, unknown>
        : {};
      return {
        payment: reusablePayment,
        subscription,
        invoiceDispatchState: getInvoiceDispatchState(metadata)
      };
    }

    const newPlanAmountStars = getStarAmount(plan.price);
    if (newPlanAmountStars === null) {
      return {
        payment: null,
        subscription,
        invoiceDispatchState: "INVALID_PLAN_PRICE" as const
      };
    }
    if (plan.isRecurring && plan.durationDays !== 30) {
      return {
        payment: null,
        subscription,
        invoiceDispatchState: "INVALID_RECURRING_PERIOD" as const
      };
    }

    const payment = await tx.payment.create({
      data: {
        projectId,
        customerId: customer.id,
        subscriptionId: subscription.id,
        provider: "TELEGRAM_STARS",
        amount: plan.price,
        currency: "XTR",
        status: "PENDING",
        idempotencyKey: randomUUID(),
        metadata: {
          source: "project_bot",
          productType: "TELEGRAM_CHANNEL_ACCESS",
          checkoutSurface: "TELEGRAM_BOT",
          projectBotId,
          planId: plan.id,
          planTitle: plan.title,
          planDescription: plan.description,
          durationDays: plan.durationDays,
          isRecurring: plan.isRecurring,
          chatIds: activeChats.map((item) => item.connectedChat.telegramChatId.toString()),
          termsVersion: "2026-11-20",
          termsAcceptedAt: now.toISOString()
        }
      }
    });

    return { payment, subscription, invoiceDispatchState: "NOT_STARTED" as const };
  });

  if (!pending.payment) {
    const checkoutError = pending.invoiceDispatchState === "INVALID_RECURRING_PERIOD"
      ? (en ? "Stars auto-renewal requires a 30-day plan. Correct the plan duration before trying again." : "Автопродление Stars доступно только для тарифа на 30 дней. Исправьте длительность тарифа и повторите покупку.")
      : pending.invoiceDispatchState === "INVALID_PLAN_PRICE"
        ? (en ? "The price must be a positive whole number of Stars, no greater than 10,000. Correct the price before trying again." : "Цена тарифа должна быть целым положительным количеством Stars и не превышать 10 000. Исправьте цену и повторите покупку.")
        : (en ? "You already have an active Stars subscription for this plan. Manage auto-renewal using /subscription. No duplicate invoice was created." : "Для этого тарифа у вас уже есть активная Stars-подписка. Управлять автопродлением можно командой /subscription. Повторный счёт не создан.");
    await ctx.reply(checkoutError);
    return;
  }

  if (pending.invoiceDispatchState !== "NOT_STARTED") {
    const message = pending.invoiceDispatchState === "SENT"
      ? (en ? "You already have an unpaid invoice for this plan. Find the previous payment message or contact /paysupport. No duplicate invoice was created to avoid double payment." : "У вас уже есть неоплаченный счёт по этому тарифу. Найдите предыдущее сообщение от бота с кнопкой оплаты. " +
        "Повторный счёт не создан, чтобы не допустить двойного списания. Используйте исходное сообщение или обратитесь в /paysupport.")
       : (en ? "An invoice request was already made, but SubPilot could not confirm that the message was saved. The invoice may have been sent. No duplicate invoice was created. Check previous messages or contact /paysupport." : "Запрос на выставление счёта уже выполнялся, но SubPilot не получил подтверждение о сохранении сообщения. Счёт мог быть отправлен. " +
        "Повторный счёт не создан во избежание двойного списания. Проверьте сообщения от бота или обратитесь в /paysupport.");
    await ctx.reply(message);
    return;
  }

  const invoiceMetadata = pending.payment.metadata &&
    typeof pending.payment.metadata === "object" &&
    !Array.isArray(pending.payment.metadata)
    ? pending.payment.metadata as Record<string, unknown>
    : {};
  const invoiceTitle = typeof invoiceMetadata.planTitle === "string"
    ? invoiceMetadata.planTitle
    : plan.title;
  const invoiceDescription = typeof invoiceMetadata.planDescription === "string"
    ? invoiceMetadata.planDescription
    : (en ? `Access to subscription «${invoiceTitle}»` : `Доступ к подписке «${invoiceTitle}»`);
  // Checkout mode and restrictions come from the immutable payment snapshot,
  // not the current plan. A plan may be edited while an invoice is pending.
  const invoiceIsRecurring = invoiceMetadata.isRecurring === true;
  const invoiceDurationDays = typeof invoiceMetadata.durationDays === "number"
    ? invoiceMetadata.durationDays
    : null;
  if (invoiceIsRecurring && invoiceDurationDays !== 30) {
    await ctx.reply(
      (en ? "The saved invoice has an invalid renewal period. Do not pay it; contact /paysupport." : "У сохранённого счёта некорректный период автопродления. Не оплачивайте его; обратитесь в /paysupport.")
    );
    return;
  }
  const invoiceAmountStars = getStarAmount(pending.payment.amount);
  if (invoiceAmountStars === null) {
    await ctx.reply((en ? "Could not verify the amount of the existing invoice. Contact the project owner." : "Не удалось проверить сумму ранее созданного счёта. Обратитесь к владельцу проекта."));
    return;
  }

  const dispatchStartedAt = new Date().toISOString();
  const dispatchClaim = await prisma.$transaction(async (tx) => {
    // Serialize the external invoice side effect as well as payment creation. Two
    // concurrent /buy updates must not both pass a stale "not dispatched" read.
    await tx.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`subscription:${projectId}:${customer.id}:${plan.id}`}, 0))) AS acquired`;
    const currentPayment = await tx.payment.findUnique({ where: { id: pending.payment.id } });
    if (!currentPayment || currentPayment.status !== "PENDING") {
      return { claimed: false, reason: "STATUS_CHANGED" as const };
    }
    const currentMetadata = currentPayment.metadata && typeof currentPayment.metadata === "object" && !Array.isArray(currentPayment.metadata)
      ? currentPayment.metadata as Record<string, unknown>
      : {};
    const currentDispatchState = getInvoiceDispatchState(currentMetadata);
    if (currentDispatchState !== "NOT_STARTED") {
      return { claimed: false, reason: currentDispatchState };
    }
    const updated = await tx.payment.updateMany({
      where: { id: pending.payment.id, status: "PENDING" },
      data: { metadata: { ...currentMetadata, invoiceDispatchStartedAt: dispatchStartedAt } }
    });
    return { claimed: updated.count === 1, reason: updated.count === 1 ? "CLAIMED" as const : "STATUS_CHANGED" as const };
  });
  if (!dispatchClaim.claimed) {
    if (dispatchClaim.reason === "SENT") {
      await ctx.reply((en ? "You already have an unpaid invoice for this plan. Find the previous bot message. No duplicate invoice was created to avoid double payment. If you cannot find it, contact /paysupport." : "У вас уже есть неоплаченный счёт по этому тарифу. Найдите предыдущее сообщение от бота. Повторный счёт не создан, чтобы избежать двойной оплаты. Если сообщение не найдено, обратитесь в /paysupport."));
    } else if (dispatchClaim.reason === "AMBIGUOUS") {
      await ctx.reply((en ? "An invoice request was already made, but confirmation was not saved. The invoice may have been sent. Check previous bot messages or contact /paysupport; no second invoice was created." : "Запрос на выставление счёта уже выполнялся, но подтверждение не сохранено. Счёт мог быть отправлен. Проверьте сообщения от бота или обратитесь в /paysupport; второй счёт не создан."));
    } else {
      await ctx.reply((en ? "The invoice status has changed. Do not start a new purchase; contact /paysupport." : "Статус счёта уже изменился. Не создавайте новую покупку; проверьте поддержку по оплате через /paysupport."));
    }
    return;
  }

  let invoiceMessageId: number;
  try {
    if (invoiceIsRecurring) {
      const invoiceLink = await bot.api.createInvoiceLink(
        invoiceTitle.slice(0, 32),
        invoiceDescription.slice(0, 255),
        pending.payment.id,
        "",
        "XTR",
        [{ label: invoiceTitle.slice(0, 32), amount: invoiceAmountStars }],
        { subscription_period: 2_592_000 }
      );
      const sent = await ctx.api.sendMessage(
        ctx.chat.id,
        en ? `Monthly subscription «${invoiceTitle}». Telegram will automatically charge ${invoiceAmountStars} ⭐ every 30 days until auto-renewal is cancelled.` : "Ежемесячная подписка «" + invoiceTitle + "». Telegram будет автоматически списывать " +
          invoiceAmountStars + " ⭐ каждые 30 дней, пока автопродление не будет отменено.",
        { reply_markup: new InlineKeyboard().url((en ? "Pay and enable auto-renewal" : "Оплатить и включить автопродление"), invoiceLink) }
      );
      invoiceMessageId = sent.message_id;
    } else {
      const sent = await ctx.api.sendInvoice(
        ctx.chat.id,
        invoiceTitle.slice(0, 32),
        invoiceDescription.slice(0, 255),
        pending.payment.id,
        "XTR",
        [{ label: invoiceTitle.slice(0, 32), amount: invoiceAmountStars }]
      );
      invoiceMessageId = sent.message_id;
    }
  } catch (error) {
    // Telegram may have received the request even when the client did not receive a definitive response.
    // Keep the payment pending and suppress retries until its normal 24-hour expiry rather than risk two invoices.
    console.error(
      "Project bot invoice dispatch has an ambiguous result:",
      error instanceof Error ? error.name : "UnknownError"
    );
    await ctx.reply(
      en ? "Telegram did not confirm whether the invoice was sent. No duplicate invoice was created. Check previous bot messages or contact /paysupport. Do not start another purchase until this is resolved." : "Telegram не дал однозначного ответа по выставлению счёта. Он мог быть отправлен, поэтому повторный счёт не создан. " +
      "Проверьте предыдущие сообщения от бота. Если счёта нет, обратитесь в поддержку через /paysupport; " +
      "не начинайте новую покупку до проверки."
    );
    return;
  }

  try {
    const recorded = await prisma.payment.updateMany({
      where: { id: pending.payment.id, status: "PENDING" },
      data: {
        metadata: {
          ...invoiceMetadata,
          invoiceDispatchStartedAt: dispatchStartedAt,
          invoiceMessageId,
          invoiceSentAt: new Date().toISOString()
        }
      }
    });
    if (recorded.count !== 1) {
      await ctx.reply(
        en ? "The invoice was sent, but its status changed before it could be saved. Do not request another invoice. Check the payment message or contact /paysupport." : "Счёт отправлен, но его статус изменился до сохранения. Не запрашивайте новый счёт; " +
        "проверьте сообщение с оплатой или обратитесь в /paysupport."
      );
    }
  } catch (error) {
    console.error(
      "Telegram invoice was sent but its message reference could not be persisted:",
      error instanceof Error ? error.name : "UnknownError"
    );
    await ctx.reply(
      en ? "The invoice was sent, but SubPilot could not save its message reference. Do not request another invoice. Use the existing payment message or contact /paysupport." : "Счёт отправлен, но SubPilot не смог сохранить его ссылку в журнале. Не запрашивайте новый счёт. " +
      "Используйте уже отправленное сообщение для оплаты или обратитесь в /paysupport."
    );
  }
}

export async function validatePreCheckout(
  query: {
    invoice_payload: string;
    from: { id: number };
    currency: string;
    total_amount: number;
  },
  projectId: string,
  projectBotId: string
): Promise<boolean> {
  const payment = await prisma.payment.findUnique({
    where: { id: query.invoice_payload },
    include: {
      customer: true,
      project: { select: { status: true } }
    }
  });

  if (!(
    payment &&
    isPaymentFromProjectBot(payment.metadata, projectBotId) &&
    payment.projectId === projectId &&
    payment.project.status === "ACTIVE" &&
    payment.provider === "TELEGRAM_STARS" &&
    payment.currency === "XTR" &&
    payment.status === "PENDING" &&
    payment.customer.telegramUserId === BigInt(query.from.id) &&
    query.currency === "XTR" &&
    Number(payment.amount.toString()) === query.total_amount
  )) return false;

  const destinations = paidInvoiceChatIds(payment.metadata);
  if (!destinations) return false;
  const eligible = await prisma.connectedChat.count({
    where: { projectId, telegramChatId: { in: destinations }, isActive: true, type: { in: ["CHANNEL", "SUPERGROUP"] } }
  });
  return eligible === destinations.length;
}

const ACCESS_DELIVERY_ERROR_CODES = new Set([
  "CONNECTED_CHAT_INACTIVE",
  "INVITE_REVOKE_FAILED",
  "SUBSCRIBER_UNBAN_FAILED",
  "SUBSCRIBER_ADMIN_BANNED",
  "MEMBERSHIP_LOOKUP_FAILED",
  "INVITE_CREATION_FAILED",
  "SOURCE_BOT_UNAVAILABLE"
]);

async function recordSubscriptionAccessDeliveryFailureUsing(
  tx: Transaction,
  subscriptionId: string,
  connectedChatId: string,
  errorCode: string,
  now = new Date()
): Promise<void> {
  const safeErrorCode = ACCESS_DELIVERY_ERROR_CODES.has(errorCode)
    ? errorCode
    : "INVITE_CREATION_FAILED";
  await tx.$queryRawUnsafe(
    'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "subscriptionId" = $1 AND "connectedChatId" = $2 FOR UPDATE',
    subscriptionId,
    connectedChatId
  );
  const key = { subscriptionId_connectedChatId: { subscriptionId, connectedChatId } };
  const current = await tx.subscriptionAccessGrant.findUnique({
    where: key,
    select: { deliveryAttempts: true }
  });
  // Failure tracking must never create an access grant. A missing permission
  // remains missing; only an explicit authorization flow may create/re-enable it.
  if (!current) return;

  const state = getAccessDeliveryFailureState(
    current.deliveryAttempts,
    now,
    safeErrorCode
  );
  await tx.subscriptionAccessGrant.update({
    where: key,
    data: {
      deliveryAttempts: state.attempts,
      deliveryNextAttemptAt: state.nextAttemptAt,
      deliveryLastError: state.lastError,
      deliveryFailedAt: state.failedAt
    }
  });

  if (state.failedAt) {
    try {
      const [subscription, chat] = await Promise.all([
        tx.subscription.findUnique({
          where: { id: subscriptionId },
          select: {
            projectId: true,
            project: { select: { name: true } },
            plan: { select: { title: true } }
          }
        }),
        tx.connectedChat.findUnique({
          where: { id: connectedChatId },
          select: { title: true, username: true, telegramChatId: true }
        })
      ]);
      if (subscription && chat) {
        const chatName = chat.title ?? chat.username ?? chat.telegramChatId.toString();
        await enqueueProjectOwnerNotificationUsing(tx, {
          projectId: subscription.projectId,
          dedupeKey: `subscription:${subscriptionId}:access-delivery-dead-letter:${connectedChatId}:${state.failedAt.getTime()}`,
          eventType: "access_delivery_dead_letter",
          messageTextEn: `🚨 SubPilot stopped automatic access delivery after 10 failed attempts.\nProject: «${subscription.project.name}»\nPlan: «${subscription.plan.title}»\nDestination: ${chatName}\nError code: ${state.lastError}\n` +
            "Fix the original bot permissions or destination connection, then use /faileddeliveries and /retrydelivery ID in the central bot.",
          messageText:
            "🚨 SubPilot остановил автоматическую выдачу доступа после 10 неудачных попыток.\n" +
            `Проект: «${subscription.project.name}»\nТариф: «${subscription.plan.title}»\n` +
            `Площадка: ${chatName}\nКод ошибки: ${state.lastError}\n` +
            "Исправьте права исходного бота или подключение площадки, затем выполните /faileddeliveries и /retrydelivery ID в центральном боте."
        });
      }
    } catch (error) {
      console.error(
        "Could not notify workspace owner about access delivery dead letter:",
        error instanceof Error ? error.name : "UnknownError"
      );
    }
  }
}

export async function recordSubscriptionAccessDeliveryFailure(
  subscriptionId: string,
  connectedChatId: string,
  errorCode: string,
  now = new Date()
): Promise<void> {
  await prisma.$transaction((tx) =>
    recordSubscriptionAccessDeliveryFailureUsing(tx, subscriptionId, connectedChatId, errorCode, now)
  );
}

export async function recordSubscriptionAccessRevocationFailure(
  subscriptionId: string,
  grantId: string,
  errorCode: string,
  now = new Date(),
  fence?: { lease: SubscriptionAccessScopeLease; retryAt: Date; revokedInviteLink?: string },
  expectedInviteLink?: string
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(
      'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
      subscriptionId
    );
    await tx.$queryRawUnsafe(
      'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "id" = $1 FOR UPDATE',
      grantId
    );
    if (fence) {
      const checkedAt = new Date();
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        'SELECT "id" FROM "SubscriptionAccessScope" WHERE "id" = $1 AND "leaseToken" = $2 ' +
        `AND "desiredRevision" = $3 AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE`,
        fence.lease.id, fence.lease.leaseToken, fence.lease.revision
      );
      if (!rows.length || !await failSubscriptionAccessScope(tx, fence.lease, {
        now: checkedAt, retryAt: fence.retryAt, errorCode: "ACCESS_SCOPE_" + errorCode
      })) return;
    }
    const [subscription, current] = await Promise.all([
      tx.subscription.findUnique({
        where: { id: subscriptionId },
        select: { status: true, endsAt: true }
      }),
      tx.subscriptionAccessGrant.findUnique({
        where: { id: grantId },
        select: {
          subscriptionId: true,
          revokedAt: true,
          revocationReason: true,
          inviteLink: true,
          revocationAttempts: true,
          revocationLastError: true
        }
      })
    ]);
    if (!subscription || !current || current.subscriptionId !== subscriptionId) return;
    // A delayed failed Telegram revoke belongs to the captured invite URL only.
    // Do not charge its retry budget to a newer manual re-grant.
    if (expectedInviteLink !== undefined && current.inviteLink !== expectedInviteLink) return;

    // Normal expiry/admin-revoke work is retryable only while the entitlement is
    // still due. A paid renewal may have won after the failed Telegram call.
    // ADMIN_EXCLUDED invite cleanup remains retryable independently of parent status.
    const subscriptionStillDue = subscription.status === "EXPIRED" ||
      subscription.status === "CANCELLED" ||
      (subscription.status === "ACTIVE" && subscription.endsAt !== null && subscription.endsAt <= now);
    const pendingAdminExcludedInvite =
      current.revocationReason === "ADMIN_EXCLUDED" &&
      current.revokedAt !== null &&
      Boolean(current.inviteLink);
    const pendingNaturalRevocation = current.revokedAt === null && subscriptionStillDue;
    if (!pendingAdminExcludedInvite && !pendingNaturalRevocation) return;

    if (current.revocationLastError === "MEMBER_BAN_IN_PROGRESS" &&
        errorCode !== "MEMBER_MODERATION_REVIEW_REQUIRED") errorCode = "MEMBER_BAN_OWNERSHIP_UNCERTAIN";
    const retry = getAccessRevocationRetryState(current.revocationAttempts, now, errorCode);
    const requiresManualReview = errorCode === "MEMBER_MODERATION_REVIEW_REQUIRED" ||
      errorCode === "MEMBER_BAN_OWNERSHIP_UNCERTAIN" ||
      errorCode === "LEGACY_GROUP_REMOVAL_REVIEW";
    await tx.subscriptionAccessGrant.update({
      where: { id: grantId },
      data: {
        ...(requiresManualReview && fence?.revokedInviteLink && current.inviteLink === fence.revokedInviteLink
          ? { inviteLink: "", expiresAt: new Date(0) } : {}),
        revocationAttempts: retry.attempts,
        // Manual moderation is not a transient Telegram failure. Repeated
        // automated retries cannot resolve it and must not flood the owner.
        revocationNextAttemptAt: requiresManualReview ? new Date("2100-01-01T00:00:00.000Z") : retry.nextAttemptAt,
        revocationLastError: retry.lastError
      }
    });
    if (requiresManualReview && pendingNaturalRevocation) {
      const details = await tx.subscriptionAccessGrant.findUnique({
        where: { id: grantId },
        select: {
          connectedChat: { select: { telegramChatId: true, title: true } },
          subscription: {
            select: {
              projectId: true,
              customer: { select: { telegramUserId: true } }
            }
          }
        }
      });
      if (details) {
        await enqueueProjectOwnerNotificationUsing(tx, {
          projectId: details.subscription.projectId,
          dedupeKey: "access-moderation-review:" + grantId,
          eventType: "ACCESS_MODERATION_REVIEW",
          messageTextEn: `Manual access review is required after subscription expiry.\nChat: ${details.connectedChat.title || details.connectedChat.telegramChatId.toString()}\nTelegram chat ID: ${details.connectedChat.telegramChatId.toString()}\nTelegram user ID: ${details.subscription.customer.telegramUserId.toString()}\nReason: ${errorCode}\n` +
            "Open the project → Subscriptions and access → Manual review. Check membership status and restrictions in Telegram.",
          messageText:
            "Требуется ручная проверка доступа после завершения подписки.\n" +
            "Чат: " + (details.connectedChat.title || details.connectedChat.telegramChatId.toString()) + "\n" +
            "Telegram chat ID: " + details.connectedChat.telegramChatId.toString() + "\n" +
            "Telegram user ID: " + details.subscription.customer.telegramUserId.toString() + "\n" +
            "Причина: " + errorCode + "\n" +
            "Откройте проект → «Подписки и доступ» → «Ручная проверка». Проверьте статус участника и ограничения в Telegram."
        });
      }
    }
  }, { maxWait: 10_000, timeout: 30_000 });
}

/**
 * Reconcile one subscription's invitation without holding a database
 * transaction open during Telegram network calls. The durable customer/chat
 * lease fences this flow against every other migrated access operation.
 */
export async function deliverSubscriptionAccess(
  bot: Bot,
  subscriptionId: string,
  chatIds?: string[],
  isLifecycleLeaseOwned: () => boolean = () => true,
  preclaimedScopeLease?: SubscriptionAccessScopeLease
): Promise<{ links: string[]; alreadyJoined: string[]; failed: string[]; blocked: string[] }> {
  const results = {
    links: [] as string[],
    alreadyJoined: [] as string[],
    failed: [] as string[],
    blocked: [] as string[]
  };
  const subscription = await prisma.subscription.findUnique({
    where: { id: subscriptionId },
    include: {
      customer: true,
      plan: { include: { chats: { include: { connectedChat: true } } } }
    }
  });
  const initialNow = new Date();
  if (
    !subscription ||
    subscription.status !== "ACTIVE" ||
    (subscription.endsAt !== null && subscription.endsAt <= initialNow)
  ) return results;

  const targetChats = chatIds
    ? await prisma.connectedChat.findMany({
        where: {
          projectId: subscription.projectId,
          telegramChatId: {
            in: chatIds.filter((id) => /^-?\d+$/.test(id)).map((id) => BigInt(id))
          }
        }
      })
    : subscription.plan.chats.map((item) => item.connectedChat);

  for (const chat of targetChats) {
    if (!isLifecycleLeaseOwned()) return results;
    const label = chat.title ?? chat.username ?? chat.telegramChatId.toString();
    const prepared = await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(
        'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
        subscriptionId
      );
      await tx.$queryRawUnsafe(
        'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "subscriptionId" = $1 AND "connectedChatId" = $2 FOR UPDATE',
        subscriptionId,
        chat.id
      );
      const [currentSubscription, currentGrant] = await Promise.all([
        tx.subscription.findUnique({
          where: { id: subscriptionId },
          select: {
            customerId: true,
            status: true,
            startsAt: true,
            endsAt: true
          }
        }),
        tx.subscriptionAccessGrant.findUnique({
          where: {
            subscriptionId_connectedChatId: {
              subscriptionId,
              connectedChatId: chat.id
            }
          },
          select: {
            id: true,
            inviteLink: true,
            expiresAt: true,
            joinedAt: true,
            revokedAt: true
          }
        })
      ]);
      if (!currentSubscription || !currentGrant) return { state: "MISSING" as const };
      const now = new Date();
      if (!isSubscriptionAccessPermissionActive({
        subscriptionStatus: currentSubscription.status,
        subscriptionStartsAt: currentSubscription.startsAt,
        subscriptionEndsAt: currentSubscription.endsAt,
        grantRevokedAt: currentGrant.revokedAt
      }, now)) return { state: "BLOCKED" as const };

      await lockSubscriptionAccessScope(tx, currentSubscription.customerId, chat.id);
      if (preclaimedScopeLease) {
        const scope = await tx.subscriptionAccessScope.findUnique({
          where: {
            customerId_connectedChatId: {
              customerId: currentSubscription.customerId,
              connectedChatId: chat.id
            }
          },
          select: {
            desiredRevision: true,
            leaseToken: true,
            leaseExpiresAt: true
          }
        });
        if (
          preclaimedScopeLease.customerId !== currentSubscription.customerId ||
          preclaimedScopeLease.connectedChatId !== chat.id ||
          !scope ||
          scope.leaseToken !== preclaimedScopeLease.leaseToken ||
          scope.desiredRevision !== preclaimedScopeLease.revision ||
          scope.leaseExpiresAt === null ||
          scope.leaseExpiresAt <= now
        ) return { state: "BLOCKED" as const };
      } else {
        await requestSubscriptionAccessReconciliation(
          tx,
          currentSubscription.customerId,
          [chat.id],
          now
        );
      }
      return {
        state: "READY" as const,
        customerId: currentSubscription.customerId,
        grant: currentGrant
      };
    }, { maxWait: 10_000, timeout: 15_000 });

    if (prepared.state === "BLOCKED" || prepared.state === "MISSING") {
      if (preclaimedScopeLease) {
        await completeSubscriptionAccessScope(prisma, preclaimedScopeLease).catch(() => false);
      }
      results.blocked.push(label);
      continue;
    }

    const lease = preclaimedScopeLease ?? await claimSubscriptionAccessScope(
      prisma,
      prepared.customerId,
      chat.id,
      { leaseTtlMs: DEFAULT_SUBSCRIPTION_ACCESS_SCOPE_LEASE_TTL_MS }
    );
    if (!lease) {
      results.failed.push(label);
      continue;
    }

    let ownsScopeLease = true;
    let heartbeatRunning = false;
    const ownsLease = (): boolean => ownsScopeLease && isLifecycleLeaseOwned();
    const heartbeat = setInterval(() => {
      if (!ownsScopeLease || heartbeatRunning) return;
      heartbeatRunning = true;
      void renewSubscriptionAccessScopeLease(prisma, lease, {
        leaseTtlMs: DEFAULT_SUBSCRIPTION_ACCESS_SCOPE_LEASE_TTL_MS
      }).then((renewed) => {
        if (!renewed) ownsScopeLease = false;
      }).catch(() => {
        ownsScopeLease = false;
      }).finally(() => {
        heartbeatRunning = false;
      });
    }, Math.max(1_000, Math.floor(DEFAULT_SUBSCRIPTION_ACCESS_SCOPE_LEASE_TTL_MS / 3)));
    heartbeat.unref?.();

    const retryAt = new Date(Date.now() + Math.min(
      60 * 60 * 1000,
      60_000 * (2 ** Math.min(Math.max(lease.attempts - 1, 0), 6))
    ));
    const fail = async (errorCode: string): Promise<void> => {
      if (!ownsLease()) return;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(
          'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "subscriptionId" = $1 AND "connectedChatId" = $2 FOR UPDATE',
          subscriptionId, chat.id
        );
        await lockSubscriptionAccessScope(tx, prepared.customerId, chat.id);
        if (!await scopeStillCurrent(tx)) {
          await completeSubscriptionAccessScope(tx, lease);
          return;
        }
        const released = await failSubscriptionAccessScope(tx, lease, {
          retryAt, errorCode: "ACCESS_DELIVERY_" + errorCode
        });
        if (released) await recordSubscriptionAccessDeliveryFailureUsing(tx, subscriptionId, chat.id, errorCode);
      });
    };
    const scopeStillCurrent = async (tx: Transaction): Promise<boolean> => {
      const scope = await tx.subscriptionAccessScope.findUnique({
        where: {
          customerId_connectedChatId: {
            customerId: prepared.customerId,
            connectedChatId: chat.id
          }
        },
        select: {
          desiredRevision: true,
          leaseToken: true,
          leaseExpiresAt: true
        }
      });
      return Boolean(
        scope &&
        scope.leaseToken === lease.leaseToken &&
        scope.desiredRevision === lease.revision &&
        scope.leaseExpiresAt !== null &&
        scope.leaseExpiresAt > new Date()
      );
    };
    const settleScope = async (): Promise<boolean> => {
      if (!ownsLease()) return false;
      const completed = await completeSubscriptionAccessScope(prisma, lease);
      if (!completed) return false;
      const finalScope = await prisma.subscriptionAccessScope.findUnique({
        where: {
          customerId_connectedChatId: {
            customerId: prepared.customerId,
            connectedChatId: chat.id
          }
        },
        select: { desiredRevision: true, appliedRevision: true }
      });
      return Boolean(
        finalScope &&
        finalScope.desiredRevision === lease.revision &&
        finalScope.appliedRevision === lease.revision
      );
    };
    const updateCurrentGrant = async (
      expectedInviteLink: string,
      data: {
        inviteLink: string;
        expiresAt: Date;
        joinedAt: Date | null;
        deliveryAttempts: number;
        deliveryNextAttemptAt: Date;
        deliveryLastError: string | null;
        deliveryFailedAt: Date | null;
      }
    ): Promise<boolean> => prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(
        'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
        subscriptionId
      );
      await tx.$queryRawUnsafe(
        'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "id" = $1 FOR UPDATE',
        prepared.grant.id
      );
      await lockSubscriptionAccessScope(tx, prepared.customerId, chat.id);
      if (!await scopeStillCurrent(tx)) return false;
      const currentSubscription = await tx.subscription.findUnique({
        where: { id: subscriptionId },
        select: { status: true, startsAt: true, endsAt: true }
      });
      const currentGrant = await tx.subscriptionAccessGrant.findUnique({
        where: { id: prepared.grant.id },
        select: { revokedAt: true, inviteLink: true }
      });
      if (
        !currentSubscription ||
        !currentGrant ||
        currentGrant.inviteLink !== expectedInviteLink ||
        !isSubscriptionAccessPermissionActive({
          subscriptionStatus: currentSubscription.status,
          subscriptionStartsAt: currentSubscription.startsAt,
          subscriptionEndsAt: currentSubscription.endsAt,
          grantRevokedAt: currentGrant.revokedAt
        })
      ) return false;
      const updated = await tx.subscriptionAccessGrant.updateMany({
        where: {
          id: prepared.grant.id,
          inviteLink: expectedInviteLink,
          revokedAt: null
        },
        data
      });
      return updated.count === 1;
    }, { maxWait: 10_000, timeout: 15_000 });

    let confirmedInvite: string | null = null;
    let unpersistedInviteLink: string | null = null;
    try {
      if (!chat.isActive) {
        await fail("CONNECTED_CHAT_INACTIVE");
        results.failed.push(label);
        continue;
      }
      if (!ownsLease()) {
        results.failed.push(label);
        continue;
      }

      const telegramUserId = Number(subscription.customer.telegramUserId);
      if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) {
        await fail("INVITE_CREATION_FAILED");
        results.failed.push(label);
        continue;
      }
      // An older request may still remove a user whom getChatMember currently
      // reports as present. Keep the revision dirty until the timed removal ends.
      // Other bots in this chat observe the same Telegram membership.
      const pendingRemoval = await prisma.telegramRemovalIntent.findFirst({
        where: {
          telegramChatId: chat.telegramChatId,
          telegramUserId: subscription.customer.telegramUserId,
          untilDate: { gte: Math.floor(Date.now() / 1000) }
        },
        orderBy: { untilDate: "desc" },
        select: { untilDate: true }
      });
      if (pendingRemoval) {
        await failSubscriptionAccessScope(prisma, lease, {
          retryAt: new Date((pendingRemoval.untilDate + 1) * 1000),
          errorCode: "TIMED_REMOVAL_PENDING"
        });
        results.failed.push(label);
        continue;
      }
      let isAlreadyMember = false;
      let isBanned = false;
      try {
        const member = await bot.api.getChatMember(chat.telegramChatId.toString(), telegramUserId);
        isAlreadyMember =
          member.status === "creator" ||
          member.status === "administrator" ||
          member.status === "member" ||
          (member.status === "restricted" && member.is_member);
        isBanned = classifyTelegramMembershipDeparture(member.status, isAlreadyMember) === "ADMIN_EXCLUSION";
      } catch (error) {
        if (!isExplicitTelegramNonMemberError(error)) {
          await fail("MEMBERSHIP_LOOKUP_FAILED");
          results.failed.push(label);
          continue;
        }
      }
      if (!ownsLease()) {
        results.failed.push(label);
        continue;
      }

      const existing = prepared.grant;
      const now = new Date();
      if (isBanned) {
        await fail("SUBSCRIBER_ADMIN_BANNED");
        results.failed.push(label);
        continue;
      }

      if (isAlreadyMember) {
        if (existing.inviteLink && !existing.revokedAt && existing.expiresAt > now) {
          try {
            await bot.api.revokeChatInviteLink(chat.telegramChatId.toString(), existing.inviteLink);
          } catch (error) {
            if (!isTelegramInviteAlreadyRevoked(error)) {
              await fail("INVITE_REVOKE_FAILED");
              results.failed.push(label);
              continue;
            }
          }
        }
        if (!ownsLease()) {
          results.failed.push(label);
          continue;
        }
        const persisted = await updateCurrentGrant(existing.inviteLink, {
          inviteLink: "",
          expiresAt: new Date(0),
          joinedAt: now,
          deliveryAttempts: 0,
          deliveryNextAttemptAt: now,
          deliveryLastError: null,
          deliveryFailedAt: null
        });
        if (!persisted) {
          await settleScope();
          results.blocked.push(label);
          continue;
        }
      } else if (
        existing.inviteLink &&
        !existing.revokedAt &&
        existing.expiresAt > now &&
        !existing.joinedAt
      ) {
        const persisted = await updateCurrentGrant(existing.inviteLink, {
          inviteLink: existing.inviteLink,
          expiresAt: existing.expiresAt,
          joinedAt: null,
          deliveryAttempts: 0,
          deliveryNextAttemptAt: now,
          deliveryLastError: null,
          deliveryFailedAt: null
        });
        if (!persisted) {
          await settleScope();
          results.blocked.push(label);
          continue;
        }
        confirmedInvite = existing.inviteLink;
      } else {
        if (existing.inviteLink && !existing.revokedAt && existing.expiresAt > now) {
          try {
            await bot.api.revokeChatInviteLink(chat.telegramChatId.toString(), existing.inviteLink);
          } catch (error) {
            if (!isTelegramInviteAlreadyRevoked(error)) {
              await fail("INVITE_REVOKE_FAILED");
              results.failed.push(label);
              continue;
            }
          }
        }
        if (!ownsLease()) {
          results.failed.push(label);
          continue;
        }

        const oldInviteLink = existing.inviteLink;
        const cleared = await updateCurrentGrant(oldInviteLink, {
          inviteLink: "",
          expiresAt: new Date(0),
          joinedAt: null,
          deliveryAttempts: 0,
          deliveryNextAttemptAt: new Date(),
          deliveryLastError: null,
          deliveryFailedAt: null
        });
        if (!cleared) {
          await settleScope();
          results.blocked.push(label);
          continue;
        }
        if (!ownsLease()) {
          results.failed.push(label);
          continue;
        }

        const expiresAt = new Date(Date.now() + INVITE_LIFETIME_SECONDS * 1000);
        const invite = await bot.api.createChatInviteLink(
          chat.telegramChatId.toString(),
          {
            name: "SubPilot " + subscriptionId.slice(-12),
            expire_date: Math.floor(expiresAt.getTime() / 1000),
            member_limit: 1
          }
        );
        unpersistedInviteLink = invite.invite_link;
        if (!ownsLease()) {
          await compensateInvite(bot, subscription.projectId, chat.telegramChatId, invite.invite_link, expiresAt);
          unpersistedInviteLink = null;
          results.failed.push(label);
          continue;
        }
        const saved = await updateCurrentGrant("", {
          inviteLink: invite.invite_link,
          expiresAt,
          joinedAt: null,
          deliveryAttempts: 0,
          deliveryNextAttemptAt: new Date(),
          deliveryLastError: null,
          deliveryFailedAt: null
        });
        if (!saved) {
          // Telegram does not know about the database lease. Compensate when a
          // stale worker created a credential that it can no longer persist.
          await compensateInvite(bot, subscription.projectId, chat.telegramChatId, invite.invite_link, expiresAt);
          unpersistedInviteLink = null;
          await settleScope();
          results.blocked.push(label);
          continue;
        }
        unpersistedInviteLink = null;
        confirmedInvite = invite.invite_link;
      }

      if (!await settleScope() || !ownsLease()) {
        results.failed.push(label);
        continue;
      }
      if (confirmedInvite !== null) results.links.push(label + ": " + confirmedInvite);
      else results.alreadyJoined.push(label);
    } catch (error) {
      if (unpersistedInviteLink) {
        await compensateInvite(bot, subscription.projectId, chat.telegramChatId, unpersistedInviteLink,
          new Date(Date.now() + INVITE_LIFETIME_SECONDS * 1000));

      }
      await fail("INVITE_CREATION_FAILED").catch(() => undefined);
      console.error(
        "Could not reconcile subscription access outside a database transaction:",
        error instanceof Error ? error.name : "UnknownError"
      );
      results.failed.push(label);
    } finally {
      clearInterval(heartbeat);
    }
  }

  return results;
}

export async function processSuccessfulStarsPayment(
  bot: Bot,
  projectId: string,
  projectBotId: string,
  ctx: Context
): Promise<void> {
  const message = ctx.message;
  if (!message || !("successful_payment" in message)) return;

  const receipt = message.successful_payment;
  const payment = await prisma.payment.findUnique({
    where: { id: receipt.invoice_payload },
    include: {
      customer: true,
      subscription: {
        include: { plan: true }
      },
      project: { select: { name: true } }
    }
  });

  if (
    !payment ||
    typeof receipt.telegram_payment_charge_id !== "string" ||
    receipt.telegram_payment_charge_id.length === 0 ||
    !isPaymentFromProjectBot(payment.metadata, projectBotId) ||
    !payment.subscription ||
    payment.projectId !== projectId ||
    payment.provider !== "TELEGRAM_STARS" ||
    payment.currency !== "XTR" ||
    payment.customer.telegramUserId !== BigInt(ctx.from?.id ?? 0) ||
    receipt.currency !== "XTR" ||
    Number(payment.amount.toString()) !== receipt.total_amount
  ) {
    console.error("Telegram Stars receipt did not match a pending SubPilot payment.");
    const en = (await savedBuyerLocale(projectId, ctx)) === "en";
    await ctx.reply(en ? "Payment received, but we could not match it to an order. Keep your Telegram receipt and contact the project owner." : "Платёж получен, но заказ не удалось автоматически сопоставить. Обратитесь к владельцу проекта и сохраните квитанцию Telegram.");
    return;
  }

  const subscription = payment.subscription;
  const now = new Date();
  const metadata = payment.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata)
    ? payment.metadata as Record<string, unknown>
    : {};
  const snapshotDurationDays = Object.prototype.hasOwnProperty.call(metadata, "durationDays")
    ? (typeof metadata.durationDays === "number" &&
       Number.isInteger(metadata.durationDays) && metadata.durationDays > 0
        ? metadata.durationDays
        : null)
    : subscription.plan.durationDays;
  const snapshotPlanTitle = typeof metadata.planTitle === "string"
    ? metadata.planTitle
    : subscription.plan.title;
  const snapshotChatIds = Array.isArray(metadata.chatIds)
    ? metadata.chatIds.filter((value): value is string => typeof value === "string")
    : undefined;
  const expirationTimestamp = receipt.subscription_expiration_date;
  const expirationFromTelegram =
    typeof expirationTimestamp === "number" &&
    Number.isSafeInteger(expirationTimestamp) &&
    expirationTimestamp > 0
      ? new Date(expirationTimestamp * 1000)
      : null;
  if (
    expirationTimestamp !== undefined &&
    (!expirationFromTelegram || !Number.isFinite(expirationFromTelegram.getTime()))
  ) {
    await ctx.reply(
      payment.customer.interfaceLocale === "en" ? "Telegram returned an invalid subscription expiry date. Access was not changed automatically. Keep your receipt and contact /paysupport." : "Telegram прислал некорректную дату окончания подписки. Доступ автоматически не изменён. " +
      "Сохраните квитанцию и обратитесь в /paysupport."
    );
    return;
  }

  const recurringReceipt = receipt as typeof receipt & {
    is_recurring?: true;
    is_first_recurring?: true;
  };
  const transactionResult = await prisma.$transaction(async (tx) => {
    // Serialize all successful charges for one entitlement. Telegram may retry
    // updates, and multiple monthly renewals must extend from the latest period.
    await tx.$queryRawUnsafe('SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE', subscription.id);
    const currentSubscription = await tx.subscription.findUnique({
      where: { id: subscription.id }
    });
    if (!currentSubscription) {
      throw new Error("Subscription disappeared while processing a successful payment.");
    }

    const currentAnchorPayment = await tx.payment.findUnique({
      where: { id: payment.id },
      select: { status: true, metadata: true }
    });
    if (!currentAnchorPayment) {
      throw new Error("The original Telegram Stars payment disappeared during processing.");
    }

    // Lock every existing and newly purchased customer/chat scope before changing
    // the entitlement. This serializes this payment with expiry/delivery of any
    // other subscription belonging to the same buyer in the same Telegram chat.
    let connectedChatIds: string[] = [];
    if (snapshotChatIds !== undefined) {
      const telegramChatIds = snapshotChatIds
        .filter((value) => /^-?\d+$/.test(value))
        .map((value) => BigInt(value));
      if (telegramChatIds.length > 0) {
        const chats = await tx.connectedChat.findMany({
          where: {
            projectId,
            telegramChatId: { in: telegramChatIds }
          },
          select: { id: true, isActive: true }
        });
        connectedChatIds = getSubscriptionGrantChatIds(chats);
      }
    } else {
      const planChats = await tx.creatorPlanChat.findMany({
        where: { creatorPlanId: currentSubscription.planId },
        select: {
          connectedChatId: true,
          connectedChat: { select: { isActive: true } }
        }
      });
      connectedChatIds = getSubscriptionGrantChatIds(
        planChats.map((chat) => ({ id: chat.connectedChatId, isActive: chat.connectedChat.isActive }))
      );
    }
    const existingGrantScopes = await tx.subscriptionAccessGrant.findMany({
      where: { subscriptionId: subscription.id },
      select: { connectedChatId: true }
    });
    await lockSubscriptionAccessScopes(tx, currentSubscription.customerId, [
      ...connectedChatIds,
      ...existingGrantScopes.map((grant) => grant.connectedChatId)
    ]);

    const eventKey = "telegram-stars:" + receipt.telegram_payment_charge_id;
    const alreadyRecorded = await tx.paymentWebhookEvent.findUnique({
      where: { dedupeKey: eventKey },
      select: { id: true }
    });
    if (alreadyRecorded) {
      return {
        endsAt: currentSubscription.endsAt,
        isInitialActivation: false,
        isRenewal: false,
        paymentRecordId: payment.id,
        paymentRejected: false,
        paymentWasProcessed: false,
        accessSuppressedByAdminRevocation: false,
        isInitialRecurring: false
      };
    }

    const paymentKind = classifyTelegramStarsPayment({
      planIsRecurring: metadata.isRecurring === true,
      paymentStatus: currentAnchorPayment.status,
      initialChargeId: currentSubscription.telegramStarInitialChargeId,
      isRecurring: recurringReceipt.is_recurring,
      isFirstRecurring: recurringReceipt.is_first_recurring
    });
    if (!paymentKind) {
      return {
        endsAt: currentSubscription.endsAt,
        isInitialActivation: false,
        isRenewal: false,
        paymentRecordId: payment.id,
        paymentRejected: true,
        paymentWasProcessed: false,
        accessSuppressedByAdminRevocation: false,
        isInitialRecurring: false
      };
    }

    // A successful receipt must never reopen an explicitly cancelled entitlement.
    // This also covers a one-time or first-recurring charge that was already in flight
    // when the administrator revoked an ACTIVE subscription without a charge anchor.
    const accessSuppressedByAdminRevocation = isStarsAccessSuppressedByAdminRevocation(currentSubscription);
    const isInitialRecurring = paymentKind === "INITIAL_RECURRING";

    const currentEnd = currentSubscription.endsAt && currentSubscription.endsAt > now
      ? currentSubscription.endsAt
      : now;
    const isRecurringPayment = paymentKind !== "ONE_TIME";
    const durationBasedEnd = snapshotDurationDays
      ? new Date(currentEnd.getTime() + snapshotDurationDays * 24 * 60 * 60 * 1000)
      : null;
    const endsAt = isRecurringPayment && expirationFromTelegram
      ? (expirationFromTelegram > currentEnd ? expirationFromTelegram : currentEnd)
      : durationBasedEnd;
    const isInitialActivation = accessSuppressedByAdminRevocation
      ? false
      : paymentKind === "RECURRING_RENEWAL"
        ? false
        : currentSubscription.status !== "ACTIVE";
    let paymentRecordId = payment.id;

    if (paymentKind === "RECURRING_RENEWAL") {
      // Keep the checkout payment as the immutable invoice-payload anchor.
      // Each later Telegram charge receives its own ledger row so refunds,
      // revenue reports and idempotency remain period-specific.
      const renewalPayment = await tx.payment.create({
        data: {
          projectId: payment.projectId,
          customerId: payment.customerId,
          subscriptionId: subscription.id,
          provider: "TELEGRAM_STARS",
          providerPaymentId: receipt.telegram_payment_charge_id,
          idempotencyKey: "telegram-stars-renewal:" + receipt.telegram_payment_charge_id,
          amount: payment.amount,
          currency: "XTR",
          status: "SUCCEEDED",
          paidAt: now,
          metadata: {
            ...metadata,
            isRecurring: true,
            isRenewal: true,
            ...(accessSuppressedByAdminRevocation
              ? { accessSuppressedByAdminRevocation: true }
              : {}),
            originalPaymentId: payment.id,
            telegramPaymentChargeId: receipt.telegram_payment_charge_id,
            ...(expirationTimestamp !== undefined
              ? { subscriptionExpirationDate: expirationTimestamp }
              : {})
          }
        },
        select: { id: true }
      });
      paymentRecordId = renewalPayment.id;
    } else {
      const updated = await tx.payment.updateMany({
        where: {
          id: payment.id,
          status: { in: ["PENDING", "CANCELLED"] },
          provider: "TELEGRAM_STARS",
          providerPaymentId: null
        },
        data: {
          status: "SUCCEEDED",
          providerPaymentId: receipt.telegram_payment_charge_id,
          paidAt: now,
          ...(paymentKind === "INITIAL_RECURRING" && expirationTimestamp !== undefined
            ? {
                metadata: {
                  ...(currentAnchorPayment.metadata &&
                  typeof currentAnchorPayment.metadata === "object" &&
                  !Array.isArray(currentAnchorPayment.metadata)
                    ? currentAnchorPayment.metadata as Record<string, unknown>
                    : {}),
                  subscriptionExpirationDate: expirationTimestamp
                }
              }
            : {})
        }
      });

      if (updated.count !== 1) {
        return {
          endsAt: currentSubscription.endsAt,
          isInitialActivation: false,
          isRenewal: false,
          paymentRecordId: payment.id,
          paymentRejected: false,
          paymentWasProcessed: false,
          accessSuppressedByAdminRevocation: false,
          isInitialRecurring: false
        };
      }
    }

    if (!accessSuppressedByAdminRevocation) {
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          status: "ACTIVE",
          startsAt: currentSubscription.startsAt ?? now,
          endsAt,
          reminder3dAt: null,
          reminder1dAt: null,
          ...(paymentKind === "INITIAL_RECURRING"
            ? {
                telegramStarInitialChargeId: receipt.telegram_payment_charge_id,
                // A cancellation update can be delivered before successful_payment
                // processing finishes. Preserve that buyer decision while storing
                // the first-charge anchor.
                telegramStarSubscriptionState:
                  currentSubscription.telegramStarSubscriptionState === "CANCELED" ? "CANCELED" : "ACTIVE"
              }
            : paymentKind === "RECURRING_RENEWAL" &&
                currentSubscription.telegramStarSubscriptionState === "FAILED"
              ? { telegramStarSubscriptionState: "ACTIVE" }
              : {})
        }
      });

      // A newly paid renewal after normal expiry re-authorizes grants revoked by
      // the expiry worker. Explicitly revoked grants on still-active subscriptions
      // remain blocked and are never silently reopened by invite delivery.
      if (currentSubscription.status === "EXPIRED") {
        await tx.subscriptionAccessGrant.updateMany({
          where: {
            subscriptionId: subscription.id,
            revokedAt: { not: null },
            revocationReason: PAID_RENEWAL_RESTORABLE_REVOCATION_REASON
          },
          data: {
            revokedAt: null,
            revocationReason: null,
            inviteLink: "",
            expiresAt: new Date(0),
            joinedAt: null,
            deliveryAttempts: 0,
            deliveryNextAttemptAt: now,
            deliveryLastError: null,
            deliveryFailedAt: null,
            revocationAttempts: 0,
            revocationNextAttemptAt: now,
            revocationLastError: null
          }
        });

        // A renewal also supersedes any failed-but-not-yet-committed expiry
        // revocation attempt. Keep the permission active and restart its retry
        // clock so the next natural expiry gets a fresh first attempt.
        await tx.subscriptionAccessGrant.updateMany({
          where: { subscriptionId: subscription.id, revokedAt: null },
          data: {
            revocationAttempts: 0,
            revocationNextAttemptAt: now,
            revocationLastError: null
          }
        });
      }
    } else if (isInitialRecurring) {
      // The receipt arrived after admin revocation and supplies the first charge ID
      // only now. Persist the anchor without reopening access so the same Telegram
      // recurring chain can be cancelled immediately after this transaction commits.
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          telegramStarInitialChargeId: receipt.telegram_payment_charge_id,
          lateStarsCancelBotId: projectBotId,
          lateStarsCancelDueAt: now,
          telegramStarSubscriptionState: "ACTIVE"
        }
      });
    }

    await tx.paymentWebhookEvent.create({
      data: {
        connectionId: null,
        dedupeKey: eventKey,
        providerEventId: receipt.telegram_payment_charge_id,
        eventType: "telegram.stars.payment.succeeded",
        payload: {
          paymentId: paymentRecordId,
          originalPaymentId: payment.id,
          invoicePayload: receipt.invoice_payload,
          currency: receipt.currency,
          totalAmount: receipt.total_amount,
          telegramPaymentChargeId: receipt.telegram_payment_charge_id,
          providerPaymentChargeId: receipt.provider_payment_charge_id,
          isInitialActivation,
          isRecurring: isRecurringPayment,
          isRenewal: paymentKind === "RECURRING_RENEWAL",
          isInitialRecurring,
          accessSuppressedByAdminRevocation
        },
        processedAt: now
      }
    });

    // Persist pending access-delivery rows in the same transaction as payment
    // confirmation. The lifecycle worker can recover after a process interruption.
    if (!accessSuppressedByAdminRevocation && connectedChatIds.length > 0) {
      await tx.subscriptionAccessGrant.createMany({
        data: connectedChatIds.map((connectedChatId) => ({
          subscriptionId: subscription.id,
          connectedChatId,
          inviteLink: "",
          expiresAt: new Date(0)
        })),
        skipDuplicates: true
      });
    }

    // Commit a new desired-access generation atomically with the paid entitlement.
    // The reconciliation worker will perform Telegram side effects after commit.
    if (!accessSuppressedByAdminRevocation && connectedChatIds.length > 0) {
      await requestSubscriptionAccessReconciliation(
        tx,
        currentSubscription.customerId,
        connectedChatIds,
        now
      );
    }

    return {
      endsAt,
      isInitialActivation,
      isRenewal: paymentKind === "RECURRING_RENEWAL",
      paymentRecordId,
      paymentRejected: false,
      paymentWasProcessed: true,
      accessSuppressedByAdminRevocation,
      isInitialRecurring
    };
  });
  const { endsAt, isInitialActivation, isRenewal, paymentRecordId, paymentRejected, paymentWasProcessed, accessSuppressedByAdminRevocation, isInitialRecurring } = transactionResult;

  if (paymentRejected) {
    await ctx.reply(
      payment.customer.interfaceLocale === "en" ? "Telegram returned a receipt with inconsistent recurring payment details. Access was not changed automatically. Keep your receipt and contact /paysupport." : "Telegram прислал квитанцию с несовпадающими признаками рекуррентного платежа. " +
      "Доступ автоматически не менялся. Сохраните квитанцию и обратитесь в /paysupport."
    );
    return;
  }

  const queueNewSubscriberNotification = async (accessEndsAt: Date | null): Promise<void> => {
    const buyerName = [payment.customer.firstName, payment.customer.lastName]
      .filter(Boolean)
      .join(" ") || (payment.customer.username ? "@" + payment.customer.username : "Покупатель Telegram");
    const amountLabel = payment.currency === "XTR"
      ? payment.amount.toString() + " ⭐"
      : payment.amount.toString() + " " + payment.currency;

    await enqueueProjectOwnerNotification({
      projectId,
      dedupeKey: "payment:" + payment.id + ":new-subscriber",
      eventType: "new_subscriber",
      messageTextEn: `🎉 New subscriber\nProject: «${payment.project.name}»\nSubscriber: ${buyerName === "Покупатель Telegram" ? "Telegram buyer" : buyerName}\nPlan: «${snapshotPlanTitle}»\nPayment: ${amountLabel}\n${accessEndsAt ? "Access until: " + accessEndsAt.toLocaleString("en-GB") : "Access: unlimited"}`,
      messageText:
        "🎉 Новый подписчик\nПроект: «" + payment.project.name + "»\n" +
        "Подписчик: " + buyerName + "\nТариф: «" + snapshotPlanTitle + "»\n" +
        "Оплата: " + amountLabel + "\n" +
        (accessEndsAt ? "Доступ до: " + accessEndsAt.toLocaleString("ru-RU") : "Срок действия: без ограничения")
    });
  };

  const queueRenewalNotification = async (accessEndsAt: Date | null): Promise<void> => {
    const buyerName = [payment.customer.firstName, payment.customer.lastName]
      .filter(Boolean)
      .join(" ") || (payment.customer.username ? "@" + payment.customer.username : "Покупатель Telegram");
    await enqueueProjectOwnerNotification({
      projectId,
      dedupeKey: "payment:renewal:" + receipt.telegram_payment_charge_id,
      eventType: "subscription_renewal",
      messageTextEn: `🔁 Subscription auto-renewal confirmed\nProject: «${payment.project.name}»\nSubscriber: ${buyerName === "Покупатель Telegram" ? "Telegram buyer" : buyerName}\nPlan: «${snapshotPlanTitle}»\nPayment: ${payment.amount.toString()} ⭐\n${accessEndsAt ? "Access until: " + accessEndsAt.toLocaleString("en-GB") : "Access: unlimited"}`,
      messageText:
        "🔁 Автопродление подписки подтверждено\nПроект: «" + payment.project.name + "»\n" +
        "Подписчик: " + buyerName + "\nТариф: «" + snapshotPlanTitle + "»\n" +
        "Оплата: " + payment.amount.toString() + " ⭐\n" +
        (accessEndsAt ? "Доступ действует до: " + accessEndsAt.toLocaleString("ru-RU") : "Срок действия: без ограничения")
    });
  };

  const queueAdminRevokedChargeReview = async (
    reviewPaymentId = paymentRecordId,
    initialRenewalCancellationConfirmed?: boolean
  ): Promise<void> => {
    await enqueueProjectOwnerNotification({
      projectId,
      dedupeKey: "payment:admin-revoked-renewal-review:" + receipt.telegram_payment_charge_id,
      eventType: "renewal_after_admin_revocation_review",
      messageTextEn: `⚠️ Telegram confirmed a payment for a revoked subscription.\nProject: «${payment.project.name}»\nPlan: «${snapshotPlanTitle}»\nAmount: ${payment.amount.toString()} ⭐\nPayment ID: ${reviewPaymentId}\n` +
        (initialRenewalCancellationConfirmed === true ? "Auto-renewal was cancelled after the first receipt.\n" : initialRenewalCancellationConfirmed === false ? "🚨 Telegram did not confirm cancellation of auto-renewal. Check the recurring subscription through the original bot urgently.\n" : "") +
        "The payment was recorded but did not extend access. Verify administrative cancellation and issue a refund via /refundpayment if necessary.",
      messageText:
        "⚠️ Telegram подтвердил платёж по уже отозванной подписке.\n" +
        "Проект: «" + payment.project.name + "»\nТариф: «" + snapshotPlanTitle + "»\n" +
        "Сумма: " + payment.amount.toString() + " ⭐\n" +
        "ID платежа: " + reviewPaymentId + "\n" +
        (initialRenewalCancellationConfirmed === true
          ? "Автопродление отключено после получения первой квитанции.\n"
          : initialRenewalCancellationConfirmed === false
            ? "🚨 Telegram не подтвердил отключение автопродления. Срочно проверьте рекуррентную подписку через исходного бота.\n"
            : "") +
        "Платёж учтён, но не продлил доступ. Проверьте завершение административной отмены и при необходимости оформите возврат через /refundpayment."
    });
  };

  const cancelLateInitialRecurringRenewal = () => reconcileLateStarsCancellation(
    subscription.id, projectBotId, receipt.telegram_payment_charge_id,
    (args) => bot.api.raw.editUserStarSubscription(args)
  );

  if (!paymentWasProcessed) {
    // The payment/entitlement transaction commits before the notification queue is written.
    // On a webhook retry, recover a missed first-activation alert from the transactionally
    // persisted event payload. The notification dedupe key makes this safe after partial success.
    const successfulEvent = await prisma.paymentWebhookEvent.findUnique({
      where: { dedupeKey: "telegram-stars:" + receipt.telegram_payment_charge_id },
      select: { payload: true }
    });
    const eventPayload = successfulEvent?.payload && typeof successfulEvent.payload === "object" &&
      !Array.isArray(successfulEvent.payload)
      ? successfulEvent.payload as Record<string, unknown>
      : null;
    const processedPaymentId = typeof eventPayload?.paymentId === "string"
      ? eventPayload.paymentId
      : payment.id;
    const currentPayment = await prisma.payment.findUnique({
      where: { id: processedPaymentId },
      select: { status: true }
    });
    if (eventPayload?.accessSuppressedByAdminRevocation === true && currentPayment?.status === "SUCCEEDED") {
      const renewalCancellationConfirmed = eventPayload.isInitialRecurring === true
        ? await cancelLateInitialRecurringRenewal()
        : undefined;
      await queueAdminRevokedChargeReview(processedPaymentId, renewalCancellationConfirmed);
      await ctx.reply(
        renewalCancellationConfirmed === false
          ? (payment.customer.interfaceLocale === "en" ? "Payment was received after an administrative access revocation request. Telegram has not confirmed cancellation of auto-renewal; access was not extended. Contact the project owner or /paysupport urgently." : "Платёж получен после запроса административного отзыва. Telegram пока не подтвердил отключение автопродления; доступ не продлён. Срочно обратитесь к владельцу проекта или в /paysupport.")
          : (payment.customer.interfaceLocale === "en" ? "Payment was received after an administrative access revocation request. The payment was recorded, but access was not extended. Contact the project owner or /paysupport about the payment." : "Платёж получен после запроса административного отзыва. Оплата учтена, но срок доступа не продлён. Обратитесь к владельцу проекта или в /paysupport по вопросу платежа.")
      );
      return;
    }
    if (shouldQueueNewSubscriberNotification(successfulEvent?.payload, currentPayment?.status ?? "UNKNOWN")) {
      await queueNewSubscriberNotification(endsAt);
    }
    if (eventPayload?.isRenewal === true && currentPayment?.status === "SUCCEEDED") {
      await queueRenewalNotification(endsAt);
    }

    await ctx.reply((payment.customer.interfaceLocale === "en" ? "This payment has already been processed. Use /access to retrieve current invite links." : "Этот платёж уже был обработан. Для получения актуальных ссылок используйте /access."));
    return;
  }

  const latestPayment = await prisma.payment.findUnique({
    where: { id: paymentRecordId },
    select: { status: true }
  });

  if (latestPayment?.status !== "SUCCEEDED") {
    await ctx.reply((payment.customer.interfaceLocale === "en" ? "Payment has not yet been confirmed in the system. Keep your Telegram receipt and contact the project owner." : "Оплата пока не подтверждена в системе. Квитанцию Telegram сохраните и обратитесь к владельцу проекта."));
    return;
  }



  if (accessSuppressedByAdminRevocation) {
    const renewalCancellationConfirmed = isInitialRecurring
      ? await cancelLateInitialRecurringRenewal()
      : undefined;
    await queueAdminRevokedChargeReview(paymentRecordId, renewalCancellationConfirmed);
    await ctx.reply(
      renewalCancellationConfirmed === false
        ? (payment.customer.interfaceLocale === "en" ? "Payment was received after an administrative access revocation request. Telegram has not confirmed cancellation of auto-renewal; access was not extended. Contact the project owner or /paysupport urgently." : "Платёж получен после запроса административного отзыва. Telegram пока не подтвердил отключение автопродления; доступ не продлён. Срочно обратитесь к владельцу проекта или в /paysupport.")
        : (payment.customer.interfaceLocale === "en" ? "Telegram confirmed a charge after an administrative access revocation request. The payment was recorded, but access was not extended. Contact the project owner or /paysupport to review the payment." : "Telegram подтвердил списание после запроса административного отзыва. Оплата учтена, но срок доступа не продлён. Обратитесь к владельцу проекта или в /paysupport для проверки платежа.")
    );
    return;
  }

  if (isInitialActivation) {
    await queueNewSubscriberNotification(endsAt);
  } else if (isRenewal) {
    await queueRenewalNotification(endsAt);
  }

  const access = await deliverSubscriptionAccess(bot, subscription.id, snapshotChatIds);
  const en = payment.customer.interfaceLocale === "en";
  const messageParts = [
    en ? "Telegram Stars payment confirmed. Your subscription is active." : "Оплата в Telegram Stars подтверждена. Подписка активна."
  ];

  if (endsAt) {
    messageParts.push(en ? `Access valid until: ${endsAt.toLocaleString("en-GB")}.` : `Доступ действует до: ${endsAt.toLocaleString("ru-RU")}.`);
  } else {
    messageParts.push(en ? "Access duration: unlimited." : "Срок действия: без ограничения.");
  }

  if (access.links.length > 0) {
    messageParts.push(en ? "Your invite links (each valid for 24 hours and intended for one member):" : "Ваши ссылки для вступления (каждая действует 24 часа и рассчитана на одного участника):");
    messageParts.push(...access.links);
  }

  if (access.alreadyJoined.length > 0) {
    messageParts.push(en ? `You are already a member of: ${access.alreadyJoined.join(", ")}.` : `Вы уже состоите в: ${access.alreadyJoined.join(", ")}.`);
  }

  if (access.failed.length > 0) {
    messageParts.push(
      en ? `Could not create links immediately for: ${access.failed.join(", ")}. Payment is confirmed; SubPilot will retry automatically. You can also request links using /access.` : `Не удалось сразу создать ссылки для: ${access.failed.join(", ")}. Платёж подтверждён; SubPilot повторит выдачу автоматически. Также можно запросить ссылки командой /access.`
    );
    await enqueueProjectOwnerNotification({
      projectId,
      dedupeKey: "subscription:" + subscription.id + ":access-delivery-pending",
      eventType: "access_delivery_pending",
      messageTextEn: `⚠️ Automatic access delivery failed for plan «${snapshotPlanTitle}». SubPilot will retry. Check bot permissions and connected destinations: ${access.failed.join(", ")}`,
      messageText:
        "⚠️ Не удалось автоматически выдать доступ по тарифу «" + snapshotPlanTitle +
        "». SubPilot повторит попытку. Проверьте права бота и состояние подключённых площадок: " +
        access.failed.join(", ")
    });
  }

  if (access.blocked.length > 0) {
    messageParts.push(
      en ? "Access has been disabled for the following destinations, so no new invitations were issued: " + access.blocked.join(", ") + ". Contact the project owner to request access again." : "Для следующих площадок отдельное право доступа отключено, поэтому новые приглашения не выдавались: " +
      access.blocked.join(", ") + ". Обратитесь к владельцу проекта для повторного предоставления доступа."
    );
    await enqueueProjectOwnerNotification({
      projectId,
      dedupeKey: "subscription:" + subscription.id + ":access-permission-blocked",
      eventType: "access_permission_blocked",
      messageTextEn: `⚠️ An invitation was requested for a revoked or missing access permission for plan «${snapshotPlanTitle}». Destinations: ${access.blocked.join(", ")}. SubPilot did not restore permission automatically.`,
      messageText:
        "⚠️ Попытка выдать приглашение для отозванного или отсутствующего права доступа по тарифу «" +
        snapshotPlanTitle + "». Площадки: " + access.blocked.join(", ") +
        ". SubPilot не восстановил разрешение автоматически."
    });
  }

  await ctx.reply(messageParts.join("\n\n"));
}

export async function processRefundedStarsPayment(
  projectBotId: string,
  ctx: Context
): Promise<void> {
  const message = ctx.message;
  const chat = ctx.chat;
  if (!message || !("refunded_payment" in message)) return;
  if (!chat || chat.type !== "private") {
    console.error("Telegram sent a Stars refund update outside a private buyer chat.");
    return;
  }

  const receipt = message.refunded_payment;
  const anchorPayment = await prisma.payment.findUnique({
    where: { id: receipt.invoice_payload },
    include: { customer: true }
  });
  if (!anchorPayment) {
    console.error("Telegram Stars refund update did not match a SubPilot invoice anchor.");
    return;
  }

  const anchorMetadata = anchorPayment.metadata && typeof anchorPayment.metadata === "object" &&
    !Array.isArray(anchorPayment.metadata)
    ? anchorPayment.metadata as Record<string, unknown>
    : {};
  let payment = anchorPayment;
  if (anchorPayment.providerPaymentId !== receipt.telegram_payment_charge_id) {
    if (anchorMetadata.isRecurring !== true || !anchorPayment.subscriptionId) {
      console.error("Telegram Stars refund charge did not match the original payment.");
      return;
    }
    const renewalPayment = await prisma.payment.findFirst({
      where: {
        projectId: anchorPayment.projectId,
        customerId: anchorPayment.customerId,
        subscriptionId: anchorPayment.subscriptionId,
        provider: "TELEGRAM_STARS",
        providerPaymentId: receipt.telegram_payment_charge_id
      },
      include: { customer: true }
    });
    if (!renewalPayment) {
      console.error("Telegram Stars refund update did not match a recorded renewal charge.");
      return;
    }
    payment = renewalPayment;
  }

  const metadata = payment.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata)
    ? payment.metadata as Record<string, unknown>
    : {};
  const originProjectBotId = typeof metadata.projectBotId === "string" ? metadata.projectBotId : null;
  const matches = matchesTelegramStarsRefundReceipt({
    id: payment.id,
    originalPaymentId: typeof metadata.originalPaymentId === "string" ? metadata.originalPaymentId : null,
    provider: payment.provider,
    currency: payment.currency,
    amount: payment.amount.toString(),
    providerPaymentId: payment.providerPaymentId,
    customerTelegramUserId: payment.customer.telegramUserId.toString(),
    originProjectBotId
  }, receipt, chat.id, projectBotId);

  if (!matches) {
    console.error("Telegram Stars refund update failed payment, buyer, bot, amount or charge validation.");
    return;
  }
  if (payment.status !== "SUCCEEDED" && payment.status !== "REFUNDING" && payment.status !== "REFUNDED") {
    console.error("Telegram Stars refund update matched a payment in an unexpected state:", payment.status);
    return;
  }

  const refundedAt = new Date();
  await prisma.$transaction((tx) => reconcileTelegramStarsRefundUsing(tx, {
    paymentId: payment.id,
    providerPaymentId: receipt.telegram_payment_charge_id,
    subscriptionId: payment.subscriptionId,
    refundedAt,
    telegramUserId: payment.customer.telegramUserId,
    amount: payment.amount.toString(),
    currency: payment.currency
  }));
}

/**
 * Processes a single update for a connected project bot.
 * No polling is started; updates are dispatched by the authenticated webhook route.
 */
export async function handleProjectBotUpdate(
  botToken: string,
  projectId: string,
  projectBotId: string,
  update: TelegramUpdate,
  updateId: number,
  sequenceEpoch: number,
  projectBot = new Bot(botToken)
): Promise<void> {

  const subscriptionUpdate = parseTelegramStarSubscriptionUpdate(update as unknown);
  if (subscriptionUpdate) {
    const payment = await prisma.payment.findUnique({
      where: { id: subscriptionUpdate.invoicePayload },
      select: {
        projectId: true,
        customerId: true,
        subscriptionId: true,
        provider: true,
        currency: true,
        providerPaymentId: true,
        metadata: true,
        customer: { select: { telegramUserId: true } }
      }
    });
    const metadata = payment?.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata)
      ? payment.metadata as Record<string, unknown>
      : null;

    // Subscription-state updates are accepted only for a recurring Stars checkout
    // created by this exact project bot. One-time invoices cannot mutate recurring state.
    if (
      payment &&
      payment.projectId === projectId &&
      payment.subscriptionId &&
      payment.provider === "TELEGRAM_STARS" &&
      payment.currency === "XTR" &&
      payment.customer.telegramUserId === BigInt(subscriptionUpdate.telegramUserId) &&
      metadata?.source === "project_bot" &&
      metadata.projectBotId === projectBotId &&
      metadata.isRecurring === true
    ) {
      await prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(
          'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
          payment.subscriptionId
        );
        const current = await tx.subscription.findUnique({
          where: { id: payment.subscriptionId! },
          select: {
            projectId: true,
            customerId: true,
            status: true,
            telegramStarInitialChargeId: true,
            telegramStarSubscriptionLastUpdateId: true,
            telegramStarSubscriptionSequenceEpoch: true,
            adminStarsCancelPending: true
          }
        });
        if (
          !current ||
          current.status === "CANCELLED" ||
          current.projectId !== projectId ||
          current.customerId !== payment.customerId ||
          current.telegramStarInitialChargeId !== payment.providerPaymentId ||
          !shouldProcessTelegramUpdate(
            updateId,
            current.telegramStarSubscriptionLastUpdateId === null
              ? null
              : BigInt(current.telegramStarSubscriptionLastUpdateId),
            current.telegramStarSubscriptionSequenceEpoch,
            sequenceEpoch
          )
        ) {
          return;
        }

        // A buyer cancellation stops future renewals; access remains valid until
        // the already-paid Telegram subscription period expires.
        await tx.subscription.update({
          where: { id: payment.subscriptionId! },
          data: {
            telegramStarSubscriptionState: subscriptionUpdate.state,
            telegramStarSubscriptionLastUpdateId: updateId,
            telegramStarSubscriptionSequenceEpoch: sequenceEpoch,
            ...(current.adminStarsCancelPending && subscriptionUpdate.state === "CANCELED"
              ? { adminStarsCancelDueAt: new Date(), adminStarsCancelClaim: null }
              : {})
          }
        });
      });
    }
  }

  // The Bot API subscription update is handled above as a dedicated top-level
  // update. grammY does not route this update type; passing it to handleUpdate
  // would require botInfo initialization and can reject an otherwise processed
  // cancellation/resume event.
  if (subscriptionUpdate) return;

  projectBot.on("my_chat_member", async (ctx) => {
    const chat = ctx.myChatMember.chat;

    const chatType =
      chat.type === "channel" ? "CHANNEL" :
      chat.type === "group" ? "GROUP" :
      chat.type === "supergroup" ? "SUPERGROUP" :
      null;

    if (!chatType) return;

    const telegramChatId = BigInt(chat.id);
    const existingChat = await prisma.connectedChat.findUnique({
      where: { projectId_telegramChatId: { projectId, telegramChatId } },
      select: {
        isActive: true,
        lastBotStatusUpdateId: true,
        lastBotStatusSequenceEpoch: true
      }
    });
    if (existingChat && !shouldProcessTelegramUpdate(
      updateId,
      existingChat.lastBotStatusUpdateId === null ? null : BigInt(existingChat.lastBotStatusUpdateId),
      existingChat.lastBotStatusSequenceEpoch,
      sequenceEpoch
    )) {
      return;
    }

    const hasRequiredRights = hasRequiredSubscriptionChatRights(ctx.myChatMember.new_chat_member);

    await prisma.$transaction(async (tx) => {
      let isActive = hasRequiredRights;

      if (hasRequiredRights && !existingChat?.isActive) {
        const project = await tx.project.findUnique({
          where: { id: projectId },
          select: { workspaceId: true }
        });

        if (project) {
          // Lock the same workspace row used by control-bot quota mutations so
          // concurrent chat activations cannot exceed the per-project limit.
          await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${project.workspaceId} FOR UPDATE`;

          const billing = await tx.workspaceBilling.findUnique({
            where: { workspaceId: project.workspaceId },
            include: { platformPlan: true }
          });
          const currentUsage = billing
            ? await tx.connectedChat.count({ where: { projectId, isActive: true } })
            : 0;

          isActive = shouldActivateConnectedChat({
            hasRequiredRights,
            wasAlreadyActive: Boolean(existingChat?.isActive),
            billing: billing ? {
              status: billing.status,
              currentPeriodEnd: billing.currentPeriodEnd,
              platformPlanIsActive: billing.platformPlan.isActive,
              features: billing.platformPlan.features
            } : null,
            currentActiveChats: currentUsage
          });
        } else {
          isActive = false;
        }
      }

      await tx.connectedChat.upsert({
        where: {
          projectId_telegramChatId: {
            projectId,
            telegramChatId
          }
        },
        create: {
          projectId,
          telegramChatId,
          type: chatType,
          title: "title" in chat ? chat.title ?? null : null,
          username: "username" in chat ? chat.username ?? null : null,
          isActive,
          lastBotStatusUpdateId: updateId,
          lastBotStatusSequenceEpoch: sequenceEpoch
        },
        update: {
          type: chatType,
          title: "title" in chat ? chat.title ?? null : null,
          username: "username" in chat ? chat.username ?? null : null,
          isActive,
          lastBotStatusUpdateId: updateId,
          lastBotStatusSequenceEpoch: sequenceEpoch
        }
      });
    }, { isolationLevel: "ReadCommitted" });
  });

  const showPlans = async (ctx: Context, edit = false): Promise<void> => {
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    const en = (await savedBuyerLocale(projectId, ctx)) === "en";
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { status: true }
    });
    if (!project || project.status !== "ACTIVE") {
      const unavailableText = (en ? "This project is temporarily unavailable for new purchases." : "Этот проект временно недоступен для новых покупок.");
      if (edit && ctx.callbackQuery?.message) {
        await ctx.editMessageText(unavailableText);
      } else {
        await ctx.reply(unavailableText);
      }
      return;
    }

    const plans = await prisma.creatorPlan.findMany({
      where: {
        projectId,
        status: "ACTIVE",
        currency: "XTR",
        chats: { some: { connectedChat: { isActive: true } }, none: { connectedChat: { type: "GROUP" } } }
      },
      include: {
        chats: {
          where: { connectedChat: { isActive: true } },
          select: { connectedChatId: true }
        }
      },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }]
    });

    if (plans.length === 0) {
      if (edit && ctx.callbackQuery?.message) {
        await ctx.editMessageText((en ? "No plans available yet." : "Пока нет доступных тарифов."), {
          reply_markup: new InlineKeyboard().text((en ? "↻ Refresh" : "↻ Обновить"), "buyer:plans")
        });
      } else {
        await ctx.reply((en ? "No plans available yet." : "Пока нет доступных тарифов."));
      }
      return;
    }

    const keyboard = new InlineKeyboard();
    for (const plan of plans) {
      const duration = plan.durationDays ? (en ? `${plan.durationDays} days` : `${plan.durationDays} дн.`) : (en ? "Lifetime" : "без срока");
      keyboard.text(
        `${plan.title.slice(0, 24)} · ${plan.price.toString()} ⭐ · ${duration}`,
        `buyer:buy:${plan.id}`
      ).row();
    }
    keyboard.text((en ? "ℹ️ Help" : "ℹ️ Помощь"), "buyer:help");

    const text = (en ? "Choose a subscription. Telegram will open a secure Stars invoice." : "Выберите подписку. После выбора Telegram откроет защищённый счёт в Stars.");
    if (edit && ctx.callbackQuery?.message) {
      await ctx.editMessageText(text, { reply_markup: keyboard });
    } else {
      await ctx.reply(text, { reply_markup: keyboard });
    }
  };

  const purchaseTermsText =
    "Условия покупки цифрового доступа. Продавцом доступа и ответственным за содержание проекта является его Администратор. " +
    "Покупатель оплачивает выбранный тариф в Telegram Stars. Доступ выдаётся после подтверждения успешного платежа Telegram " +
    "и действует в течение срока, указанного в тарифе. По окончании оплаченного срока доступ к подключённым каналам и супергруппам " +
    "отключается, если подписка не продлена. До оплаты ознакомьтесь с описанием тарифа и условиями проекта. " +
    "При вопросах по оплате, ошибочной оплате или возврату используйте команду /paysupport.";

  const showPurchaseTerms = async (ctx: Context, planId: string): Promise<void> => {
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    const en = (await savedBuyerLocale(projectId, ctx)) === "en";
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { status: true }
    });
    if (!project || project.status !== "ACTIVE") {
      await ctx.reply((en ? "This project is temporarily unavailable for new purchases." : "Этот проект временно недоступен для новых покупок."));
      return;
    }
    const plan = await prisma.creatorPlan.findFirst({
      where: { id: planId, projectId, status: "ACTIVE", chats: { some: { connectedChat: { isActive: true } }, none: { connectedChat: { type: "GROUP" } } } },
      include: { chats: { include: { connectedChat: true } } }
    });

    if (!plan) {
      await ctx.reply((en ? "Plan not found or currently unavailable." : "Тариф не найден или сейчас недоступен."));
      return;
    }

    const duration = plan.durationDays ? plan.durationDays + (en ? " days" : " дней") : (en ? "Lifetime" : "без ограничения срока");
    const chats = plan.chats
      .filter((item) => item.connectedChat.isActive)
      .map((item) => item.connectedChat.title ?? item.connectedChat.username ?? item.connectedChat.telegramChatId.toString());

    await ctx.reply(
      (en ? "Review the terms before paying.\n\n" : "Перед оплатой ознакомьтесь с условиями.\n\n") +
      (en ? "Plan: «" : "Тариф: «") + plan.title + "»\n" +
      (en ? "Price: " : "Стоимость: ") + plan.price.toString() + " ⭐\n" +
      (en ? "Access duration: " : "Срок доступа: ") + duration + "\n" +
      (en ? "Channels and groups: " : "Площадки: ") + (chats.length ? chats.join(", ") : (en ? "not configured" : "не настроены")) + "\n\n" +
      (en ? "Digital access purchase terms. The project administrator is the seller and is responsible for project content. Buyers pay for the selected plan in Telegram Stars. Access is granted after Telegram confirms successful payment and lasts for the period specified in the plan. At the end of the paid period, access to linked channels and supergroups is removed unless the subscription is renewed. Review the plan description and project terms before paying. For payment questions, mistaken payments or refunds, use /paysupport." : purchaseTermsText) +
      (en ? "\n\nBy pressing the button below, you agree to these terms." : "\n\nНажатие кнопки ниже подтверждает ваше согласие с этими условиями."),
      {
        reply_markup: new InlineKeyboard()
          .text((en ? "✅ Accept terms and pay" : "✅ Принимаю условия и перейти к оплате"), "buyer:accept:" + plan.id)
          .row()
          .text((en ? "Cancel" : "Отмена"), "buyer:plans")
      }
    );
  };

  projectBot.command("terms", async (ctx) => {
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    await ctx.reply((await savedBuyerLocale(projectId, ctx)) === "en" ? "Digital access purchase terms. The project administrator is the seller and is responsible for project content. Buyers pay for the selected plan in Telegram Stars. Access is granted after Telegram confirms successful payment and lasts for the period specified in the plan. At the end of the paid period, access to linked channels and supergroups is removed unless the subscription is renewed. Review the plan description and project terms before paying. For payment questions, mistaken payments or refunds, use /paysupport." : purchaseTermsText);
  });

  projectBot.command("paysupport", async (ctx) => {
    const en = (await savedBuyerLocale(projectId, ctx)) === "en";
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        creatorUser: { select: { telegramId: true, username: true } },
        workspace: {
          select: {
            createdBy: { select: { telegramId: true, username: true } }
          }
        }
      }
    });

    const contact = project?.creatorUser ?? project?.workspace.createdBy;
    if (!contact) {
      await ctx.reply((en ? "For payment questions, contact the project administrator through the project description or official contact channel." : "По вопросам оплаты обратитесь к администратору проекта через его описание или официальный канал связи."));
      return;
    }

    const contactUrl = contact.username
      ? "https://t.me/" + contact.username
      : "tg://user?id=" + contact.telegramId.toString();
    await ctx.reply(
      (en ? "Payment and refund support. Contact the project owner: " : "Поддержка по оплате и возвратам. Напишите владельцу проекта: ") + contactUrl +
      (en ? "\nInclude the payment date and amount, and keep your Telegram receipt." : "\nУкажите дату и сумму платежа, а также сохраните квитанцию Telegram.")
    );
  });

  projectBot.command("access", async (ctx) => {
    const en = (await savedBuyerLocale(projectId, ctx)) === "en";
    if (!ctx.chat || ctx.chat.type !== "private" || !ctx.from) {
      await ctx.reply((en ? "Request links in a private chat with the project bot." : "Запросить ссылки можно только в личном чате с ботом проекта."));
      return;
    }

    const customer = await prisma.projectCustomer.findUnique({
      where: {
        projectId_telegramUserId: {
          projectId,
          telegramUserId: BigInt(ctx.from.id)
        }
      }
    });
    if (!customer) {
      await ctx.reply((en ? "You have no subscriptions in this project yet." : "У вас пока нет оформленных подписок в этом проекте."));
      return;
    }

    const subscriptions = await prisma.subscription.findMany({
      where: {
        projectId,
        customerId: customer.id,
        status: "ACTIVE",
        OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }]
      },
      include: {
        plan: { select: { title: true } },
        accessGrants: {
          select: { connectedChat: { select: { telegramChatId: true } } }
        }
      },
      orderBy: { updatedAt: "desc" }
    });

    if (subscriptions.length === 0) {
      await ctx.reply((en ? "No active subscriptions found. View plans using /plans." : "Активных подписок не найдено. Посмотреть тарифы можно командой /plans."));
      return;
    }

    const messages: string[] = [];
    for (const subscription of subscriptions) {
      // A renewed subscription can contain grants from multiple immutable
      // purchase snapshots. Let buyers recover every non-revoked destination.
      const chatIds = getSubscriptionGrantTelegramChatIds(subscription.accessGrants);
      const access = await deliverSubscriptionAccess(
        projectBot,
        subscription.id,
        chatIds.length > 0 ? chatIds : undefined
      );
      if (access.links.length > 0) {
        messages.push("«" + subscription.plan.title + "»\n" + access.links.join("\n"));
      }
      if (access.alreadyJoined.length > 0) {
        messages.push("«" + subscription.plan.title + (en ? "»: you are already a member of " : "»: вы уже состоите в ") + access.alreadyJoined.join(", "));
      }
      if (access.failed.length > 0) {
        messages.push("«" + subscription.plan.title + (en ? "»: could not create links for " : "»: не удалось создать ссылки для ") + access.failed.join(", ") + (en ? ". Try again later." : ". Повторите запрос позже."));
      }
      if (access.blocked.length > 0) {
        messages.push("«" + subscription.plan.title + (en ? "»: access has been disabled for " : "»: право доступа отключено для ") + access.blocked.join(", ") + (en ? ". Contact the project owner to request access again." : ". Обратитесь к владельцу проекта для повторного предоставления доступа."));
      }
    }

    await ctx.reply(messages.length > 0
      ? (en ? "Your current access status:\n\n" : "Актуальное состояние ваших доступов:\n\n") + messages.join("\n\n")
      : (en ? "Could not retrieve links for active subscriptions. Try again later or contact support using /paysupport." : "Для активных подписок не удалось получить ссылки. Попробуйте позже или обратитесь в поддержку через /paysupport."));
  });

  const showBuyerSubscriptionSettings = async (ctx: Context): Promise<void> => {
    if (!(await requirePrivateBuyerChat(projectId, ctx)) || !ctx.from) return;
    const en = (await savedBuyerLocale(projectId, ctx)) === "en";

    const customer = await prisma.projectCustomer.findUnique({
      where: {
        projectId_telegramUserId: {
          projectId,
          telegramUserId: BigInt(ctx.from.id)
        }
      },
      select: { id: true }
    });
    if (!customer) {
      await ctx.reply((en ? "You have no subscriptions in this project yet." : "У вас пока нет подписок в этом проекте."));
      return;
    }

    const subscriptions = await prisma.subscription.findMany({
      where: {
        projectId,
        customerId: customer.id,
        status: "ACTIVE",
        OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }]
      },
      include: { plan: { select: { title: true } } },
      orderBy: { updatedAt: "desc" }
    });

    if (subscriptions.length === 0) {
      await ctx.reply((en ? "No active subscriptions found. View plans with /plans." : "Активных подписок не найдено. Посмотреть тарифы можно командой /plans."));
      return;
    }

    const keyboard = new InlineKeyboard();
    let hasActions = false;
    const messages = subscriptions.map((subscription) => {
      const endLabel = subscription.endsAt
        ? subscription.endsAt.toLocaleString(en ? "en-GB" : "ru-RU")
        : (en ? "Lifetime" : "без ограничения");
      if (!subscription.telegramStarInitialChargeId) {
        return "«" + subscription.plan.title + (en ? "»\nAccess until: " : "»\nДоступ до: ") + endLabel +
          (en ? "\nAuto-renewal: not enabled" : "\nАвтопродление: не подключено");
      }

      const renewalLabel = subscription.telegramStarSubscriptionState === "ACTIVE"
        ? (en ? "Enabled" : "включено")
        : subscription.telegramStarSubscriptionState === "CANCELED"
          ? (en ? "Disabled" : "отключено")
          : subscription.telegramStarSubscriptionState === "FAILED"
            ? (en ? "Last update failed" : "ошибка последнего обновления")
            : (en ? "Pending confirmation" : "статус уточняется");
      if (subscription.telegramStarSubscriptionState === "ACTIVE") {
        keyboard.text((en ? "⏹ Disable auto-renewal" : "⏹ Отключить автопродление"), "star-sub:cancel:" + subscription.id).row();
        hasActions = true;
      } else if (
        subscription.telegramStarSubscriptionState === "CANCELED" &&
        (!subscription.endsAt || subscription.endsAt > new Date())
      ) {
        keyboard.text((en ? "▶️ Enable auto-renewal" : "▶️ Включить автопродление"), "star-sub:resume:" + subscription.id).row();
        hasActions = true;
      }

      return "«" + subscription.plan.title + (en ? "»\nAccess until: " : "»\nДоступ до: ") + endLabel +
        (en ? "\nAuto-renewal: " : "\nАвтопродление: ") + renewalLabel +
        (subscription.telegramStarSubscriptionState === "CANCELED"
          ? (en ? "\nAccess remains valid until the end of the paid period." : "\nДоступ сохранится до конца уже оплаченного периода.")
          : subscription.telegramStarSubscriptionState === "FAILED"
            ? (en ? "\nLast renewal failed. Check your Stars balance and subscription status in Telegram." : "\nПоследнее продление не прошло. Проверьте баланс Stars и статус подписки в Telegram.")
            : "");
    });

    const message = (en ? "Your subscriptions:\n\n" : "Ваши подписки:\n\n") + messages.join("\n\n");
    if (hasActions) {
      await ctx.reply(message, { reply_markup: keyboard });
    } else {
      await ctx.reply(message);
    }
  };

  projectBot.command("subscription", async (ctx) => {
    await showBuyerSubscriptionSettings(ctx);
  });

  const buyerLanguageKeyboard = () => new InlineKeyboard()
    .text("🇷🇺 Русский", "buyer:locale:ru").row()
    .text("🇬🇧 English", "buyer:locale:en");
  const showBuyerHome = async (ctx: Context, locale: "ru" | "en") => {
    const en = locale === "en";
    await ctx.reply(en ? "Welcome! Choose a subscription and pay securely with Telegram Stars." :
      "Добро пожаловать! Здесь можно выбрать подписку и безопасно оплатить её через Telegram Stars.", {
      reply_markup: new InlineKeyboard()
        .text(en ? "💎 View plans" : "💎 Посмотреть подписки", "buyer:plans").row()
        .text(en ? "👤 My subscriptions" : "👤 Мои подписки", "buyer:subscription").row()
        .text(en ? "ℹ️ How it works" : "ℹ️ Как это работает", "buyer:help").row()
        .text("🌐 Language / Язык", "buyer:language")
    });
  };
  projectBot.command("start", async (ctx) => {
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    const locale = await savedBuyerLocale(projectId, ctx);
    if (!locale) {
      await ctx.reply("Выберите язык / Select your language", { reply_markup: buyerLanguageKeyboard() });
      return;
    }
    await showBuyerHome(ctx, locale);
  });
  projectBot.callbackQuery("buyer:language", async (ctx) => {
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    await ctx.answerCallbackQuery();
    await ctx.reply("Выберите язык / Select your language", { reply_markup: buyerLanguageKeyboard() });
  });
  projectBot.callbackQuery(/^buyer:locale:(ru|en)$/, async (ctx) => {
    if (!(await requirePrivateBuyerChat(projectId, ctx)) || !ctx.from) return;
    await ctx.answerCallbackQuery();
    const locale = ctx.match[1] === "en" ? "en" : "ru";
    await prisma.projectCustomer.upsert({
      where: { projectId_telegramUserId: { projectId, telegramUserId: BigInt(ctx.from.id) } },
      create: { projectId, telegramUserId: BigInt(ctx.from.id), interfaceLocale: locale,
        firstName: ctx.from.first_name, lastName: ctx.from.last_name ?? null, username: ctx.from.username ?? null },
      update: { interfaceLocale: locale }
    });
    await showBuyerHome(ctx, locale);
  });

  projectBot.command("plans", async (ctx) => showPlans(ctx));

  projectBot.command("buy", async (ctx) => {
    const planId = String(ctx.match ?? "").trim();
    if (!planId) {
      await showPlans(ctx);
      return;
    }

    await showPurchaseTerms(ctx, planId);
  });

  projectBot.callbackQuery("buyer:plans", async (ctx) => {
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    await ctx.answerCallbackQuery();
    await showPlans(ctx, true);
  });

  projectBot.callbackQuery("buyer:subscription", async (ctx) => {
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    await ctx.answerCallbackQuery();
    await showBuyerSubscriptionSettings(ctx);
  });

  projectBot.callbackQuery(/^star-sub:(cancel|resume):(.+)$/, async (ctx) => {
    const en = (await savedBuyerLocale(projectId, ctx)) === "en";
    if (!(await requirePrivateBuyerChat(projectId, ctx)) || !ctx.from) return;
    await ctx.answerCallbackQuery();

    const action = ctx.match[1];
    const subscriptionId = ctx.match[2];
    if (!subscriptionId || (action !== "cancel" && action !== "resume")) return;

    const customer = await prisma.projectCustomer.findUnique({
      where: {
        projectId_telegramUserId: {
          projectId,
          telegramUserId: BigInt(ctx.from.id)
        }
      },
      select: { id: true }
    });
    if (!customer) {
      await ctx.reply((en ? "Subscription not found. Refresh using /subscription." : "Подписка не найдена. Обновите меню через /subscription."));
      return;
    }

    try {
      const queued = await queueBuyerRenewal(subscriptionId, projectId, customer.id, projectBotId, action === "cancel");
      if (!queued) {
        await ctx.reply((en ? "Subscription status changed or a request is already processing. Check /subscription." : "Состояние подписки изменилось или запрос уже обрабатывается. Проверьте /subscription."));
        return;
      }
      if (!await applyBuyerRenewal(subscriptionId, projectBotId, (args) => projectBot.api.raw.editUserStarSubscription(args))) {
        await ctx.reply((en ? "Request accepted. Check renewal status later using /subscription." : "Запрос принят. Проверьте состояние автопродления позже через /subscription."));
        return;
      }
      await ctx.reply((en ? "Request processed. Current subscription status is shown below." : "Запрос обработан. Текущее состояние подписки указано ниже."));
      await showBuyerSubscriptionSettings(ctx);
    } catch (error) {
      console.error(
        "Could not update Telegram Stars subscription renewal state:",
        error instanceof Error ? error.name : "UnknownError"
      );
      await ctx.reply((en ? "Could not change auto-renewal in Telegram. Try later or use /paysupport." : "Не удалось изменить автопродление в Telegram. Попробуйте позже или обратитесь в /paysupport."));
    }
  });
  projectBot.callbackQuery("buyer:help", async (ctx) => {
    const en = (await savedBuyerLocale(projectId, ctx)) === "en";
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    await ctx.answerCallbackQuery();
    await ctx.reply(
      (en ? "Choose a plan from the menu. Pay in Telegram Stars. After payment confirmation, the bot sends personal invite links. Each link is valid for 24 hours and intended for one member." : "Выберите тариф кнопкой в меню. Оплата проходит внутри Telegram в Stars. После подтверждения оплаты бот пришлёт персональные ссылки для вступления. Каждая ссылка действует 24 часа и рассчитана на одного участника."),
      { reply_markup: new InlineKeyboard().text((en ? "💎 Choose a plan" : "💎 Выбрать подписку"), "buyer:plans") }
    );
  });

  projectBot.callbackQuery(/^buyer:buy:(.+)$/, async (ctx) => {
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    await ctx.answerCallbackQuery();
    const planId = ctx.match[1];
    if (!planId) return;
    await showPurchaseTerms(ctx, planId);
  });

  projectBot.callbackQuery(/^buyer:accept:(.+)$/, async (ctx) => {
    if (!(await requirePrivateBuyerChat(projectId, ctx))) return;
    await ctx.answerCallbackQuery();
    const planId = ctx.match[1];
    if (!planId) return;
    await createPurchaseInvoice(projectBot, projectId, projectBotId, ctx, planId);
  });

  projectBot.on("pre_checkout_query", async (ctx) => {
    let isValid = false;
    let locale = ctx.preCheckoutQuery.from.language_code?.split(/[-_]/)[0]?.toLowerCase();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const validation = async () => {
        if (await validatePreCheckout(ctx.preCheckoutQuery, projectId, projectBotId)) return true;
        locale = (await savedBuyerLocale(projectId, ctx)) ?? locale;
        return false;
      };
      isValid = await Promise.race([
        validation(),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 7_000); })
      ]);
    } catch (error) {
      console.error("Could not validate Telegram Stars pre-checkout:",
        error instanceof Error ? error.name : "UnknownError");
    } finally {
      clearTimeout(timer);
    }
    const errorMessage = locale === "en"
      ? "This invoice could not be verified or has expired. Check your purchases before trying again."
      : "Счёт не удалось подтвердить или он устарел. Проверьте покупки перед повторной попыткой.";
    await ctx.answerPreCheckoutQuery(isValid, isValid ? undefined : errorMessage);
  });

  projectBot.on("message:successful_payment", async (ctx) => {
    await processSuccessfulStarsPayment(projectBot, projectId, projectBotId, ctx);
  });

  projectBot.on("message:refunded_payment", async (ctx) => {
    await processRefundedStarsPayment(projectBotId, ctx);
  });

  projectBot.on("chat_member", async (ctx) => {
    const inviteLink = ctx.chatMember.invite_link?.invite_link;
    const newMember = ctx.chatMember.new_chat_member;
    const telegramChatId = BigInt(ctx.chat.id);
    const telegramUserId = BigInt(newMember.user.id);
    const isMember =
      newMember.status === "member" ||
      newMember.status === "administrator" ||
      newMember.status === "creator" ||
      (newMember.status === "restricted" && newMember.is_member);

    if (newMember.user.is_bot) return;

    const cursorWhere = {
      projectBotId_telegramChatId_telegramUserId: {
        projectBotId,
        telegramChatId,
        telegramUserId
      }
    };
    const existingCursor = await prisma.telegramChatMemberCursor.findUnique({
      where: cursorWhere
    });
    if (existingCursor && !shouldProcessTelegramUpdate(
      updateId,
      BigInt(existingCursor.lastUpdateId),
      existingCursor.sequenceEpoch,
      sequenceEpoch
    )) {
      return;
    }
    const saveCursor = async (): Promise<void> => {
      await prisma.telegramChatMemberCursor.upsert({
        where: cursorWhere,
        create: {
          projectBotId,
          telegramChatId,
          telegramUserId,
          lastUpdateId: updateId,
          sequenceEpoch
        },
        update: { lastUpdateId: updateId, sequenceEpoch }
      });
    };

    if (!isMember) {
      if (newMember.status === "kicked" && newMember.until_date > 0 && ctx.chatMember.from.id === ctx.me.id) {
        const intent = await prisma.telegramRemovalIntent.findUnique({
          where: { botId_telegramChatId_telegramUserId_untilDate: {
            botId: BigInt(ctx.me.id), telegramChatId, telegramUserId, untilDate: newMember.until_date
          } }
        });
        if (intent) {
          await saveCursor();
          return;
        }
      }
      const departureKind = classifyTelegramMembershipDeparture(
        newMember.status,
        newMember.status === "restricted" ? newMember.is_member : false
      );
      if (!departureKind) {
        await saveCursor();
        return;
      }

      const affectedGrants = await prisma.subscriptionAccessGrant.findMany({
        where: {
          connectedChat: { projectId, telegramChatId },
          subscription: {
            projectId,
            customer: { telegramUserId },
            ...(departureKind === "VOLUNTARY_EXIT" ? { status: "ACTIVE" } : {})
          },
          ...(departureKind === "VOLUNTARY_EXIT"
            ? { revokedAt: null, joinedAt: { not: null } }
            : {})
        },
        select: { id: true, subscriptionId: true, connectedChatId: true }
      });

      const adminExcludedPlanTitles: string[] = [];
      let inviteRevocationFailed = false;

      for (const grant of affectedGrants) {
        const transition = await prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe(
            'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
            grant.subscriptionId
          );
          await tx.$queryRawUnsafe(
            'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "id" = $1 FOR UPDATE',
            grant.id
          );
          const [currentSubscription, currentGrant] = await Promise.all([
            tx.subscription.findUnique({
              where: { id: grant.subscriptionId },
              select: {
                customerId: true,
                status: true,
                startsAt: true,
                endsAt: true,
                plan: { select: { title: true } }
              }
            }),
            tx.subscriptionAccessGrant.findUnique({
              where: { id: grant.id },
              select: { revokedAt: true, joinedAt: true, inviteLink: true }
            })
          ]);
          if (!currentSubscription || !currentGrant) return null;
          await lockSubscriptionAccessScope(tx, currentSubscription.customerId, grant.connectedChatId);

          if (departureKind === "ADMIN_EXCLUSION") {
            // A Telegram moderation decision applies to this person's permission
            // for this chat even when a prior subscription has already expired or
            // been cancelled. Keep the moderation reason dominant over any older
            // expiry/admin reason so a later payment cannot resurrect this grant.
            const updated = await tx.subscriptionAccessGrant.updateMany({
              where: { id: grant.id },
              data: {
                revokedAt: currentGrant.revokedAt ?? new Date(),
                revocationReason: "ADMIN_EXCLUDED",
                joinedAt: null
              }
            });
            if (updated.count === 1) {
              await requestSubscriptionAccessReconciliation(
                tx,
                currentSubscription.customerId,
                [grant.connectedChatId]
              );
            }
            return updated.count === 1
              ? {
                  kind: "ADMIN_EXCLUSION" as const,
                  planTitle: currentSubscription.plan.title,
                  inviteLink: currentGrant.inviteLink
                }
              : null;
          }

          if (!isSubscriptionAccessPermissionActive({
            subscriptionStatus: currentSubscription.status,
            subscriptionStartsAt: currentSubscription.startsAt,
            subscriptionEndsAt: currentSubscription.endsAt,
            grantRevokedAt: currentGrant.revokedAt
          }) || !currentGrant.joinedAt) return null;

          const updated = await tx.subscriptionAccessGrant.updateMany({
            where: { id: grant.id, revokedAt: null, joinedAt: { not: null } },
            data: { joinedAt: null, inviteLink: "", expiresAt: new Date(0) }
          });
          return updated.count === 1
            ? { kind: "VOLUNTARY_EXIT" as const, planTitle: currentSubscription.plan.title }
            : null;
        });

        if (transition?.kind === "ADMIN_EXCLUSION") {
          adminExcludedPlanTitles.push(transition.planTitle);
          if (transition.inviteLink) {
            let revoked = false;
            try {
              await projectBot.api.revokeChatInviteLink(ctx.chat.id, transition.inviteLink);
              revoked = true;
            } catch (error) {
              revoked = isTelegramInviteAlreadyRevoked(error);
              if (!revoked) {
                inviteRevocationFailed = true;
                await recordSubscriptionAccessRevocationFailure(
                  grant.subscriptionId,
                  grant.id,
                  "INVITE_REVOKE_FAILED",
                  new Date(),
                  undefined,
                  transition.inviteLink
                );
                console.error(
                  "Could not revoke an invite after Telegram admin exclusion:",
                  error instanceof Error ? error.name : "UnknownError"
                );
              }
            }

            if (revoked) {
              await prisma.$transaction(async (tx) => {
                await tx.$queryRawUnsafe(
                  'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
                  grant.subscriptionId
                );
                await tx.$queryRawUnsafe(
                  'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "id" = $1 FOR UPDATE',
                  grant.id
                );
                await tx.subscriptionAccessGrant.updateMany({
                  where: {
                    id: grant.id,
                    revokedAt: { not: null },
                    revocationReason: "ADMIN_EXCLUDED",
                    inviteLink: transition.inviteLink
                  },
                  data: {
                    inviteLink: "",
                    expiresAt: new Date(0),
                    revocationAttempts: 0,
                    revocationNextAttemptAt: new Date(),
                    revocationLastError: null
                  }
                });
              });
            }
          }
        }
      }

      if (departureKind === "ADMIN_EXCLUSION" && adminExcludedPlanTitles.length > 0) {
        await enqueueProjectOwnerNotification({
          projectId,
          dedupeKey: "access:admin-exclusion:" + telegramChatId.toString() + ":" +
            telegramUserId.toString() + ":" + updateId,
          eventType: "subscription_access_admin_excluded",
          messageTextEn: `🚫 Telegram reported that a subscriber was removed by an administrator from «${"title" in ctx.chat ? ctx.chat.title : ctx.chat.id.toString()}».\nTelegram ID: ${telegramUserId.toString()}\nPlans: ${Array.from(new Set(adminExcludedPlanTitles)).join(", ")}\nSubPilot blocked the corresponding access permissions and will not issue new invitations. ` +
            (inviteRevocationFailed ? "Revocation of the old link could not be confirmed. SubPilot scheduled retries; check the original bot permissions. " : "") +
            "To restore access, unblock the user in Telegram and explicitly grant access again.",
          messageText:
            "🚫 Telegram сообщил об административном исключении подписчика из площадки «" +
            ("title" in ctx.chat ? ctx.chat.title : ctx.chat.id.toString()) + "».\n" +
            "Telegram ID: " + telegramUserId.toString() + "\nТарифы: " +
            Array.from(new Set(adminExcludedPlanTitles)).join(", ") + "\n" +
            "SubPilot заблокировал соответствующие права доступа и не будет повторно выдавать приглашения. " +
            (inviteRevocationFailed
              ? "Не удалось подтвердить отзыв старой ссылки. SubPilot запланировал повторные попытки; проверьте права исходного бота. "
              : "") +
            "Для восстановления доступа снимите блокировку пользователя в Telegram и выполните явную повторную выдачу доступа."
        }).catch(() => undefined);
      }

      await saveCursor();
      return;
    }

    if (!inviteLink) {
      await saveCursor();
      return;
    }

    // Also resolve revoked grants: a delayed chat_member update may arrive
    // after an admin exclusion but before Telegram confirms the old invite revoke.
    const grant = await prisma.subscriptionAccessGrant.findFirst({
      where: {
        inviteLink,
        connectedChat: { projectId, telegramChatId }
      },
      include: {
        subscription: { include: { customer: true } }
      }
    });

    if (!grant) {
      await saveCursor();
      return;
    }

    if (grant.subscription.customer.telegramUserId !== telegramUserId) {
      let inviteRevoked = false;
      try {
        await projectBot.api.revokeChatInviteLink(ctx.chat.id, inviteLink);
        inviteRevoked = true;
      } catch (error) {
        if (isTelegramInviteAlreadyRevoked(error)) {
          // A one-member link may already be expired after the unintended user consumed it.
          // Treat Telegram's explicit expired-hash response as safe revocation and issue a fresh link.
          inviteRevoked = true;
        } else {
          console.error(
            "Could not revoke an invite link used by the wrong Telegram user:",
            error instanceof Error ? error.name : "UnknownError"
          );
        }
      }

      let entryResolved = false;
      try {
        if (!await hasActiveInviteEntrantGrant(projectId, grant.connectedChatId, telegramUserId)) {
          const member = await projectBot.api.getChatMember(ctx.chat.id, newMember.user.id);
          if (member.status === "left" || member.status === "kicked" ||
              (member.status === "restricted" && !member.is_member)) {
            entryResolved = true;
          }
          // Membership cannot be removed here without racing a concurrent
          // grant or moderator decision. Escalate through the owner notification.
        } else {
          entryResolved = true;
        }
      } catch (error) {
        console.error(
          "Could not remove an unintended invite-link user:",
          error instanceof Error ? error.name : "UnknownError"
        );
      }

      if (!inviteRevoked && grant.revocationReason === "ADMIN_EXCLUDED") {
        await recordSubscriptionAccessRevocationFailure(
          grant.subscriptionId,
          grant.id,
          "INVITE_REVOKE_FAILED",
          new Date(),
          undefined,
          inviteLink
        ).catch((error: unknown) => {
          console.error(
            "Could not schedule an invite-revocation retry after an admin exclusion:",
            error instanceof Error ? error.name : "UnknownError"
          );
        });
      }

      if (inviteRevoked && grant.revocationReason === "ADMIN_EXCLUDED") {
        await prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe(
            'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
            grant.subscriptionId
          );
          await tx.$queryRawUnsafe(
            'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "id" = $1 FOR UPDATE',
            grant.id
          );
          await tx.subscriptionAccessGrant.updateMany({
            where: {
              id: grant.id,
              inviteLink,
              revokedAt: { not: null },
              revocationReason: "ADMIN_EXCLUDED"
            },
            data: {
              inviteLink: "",
              expiresAt: new Date(0),
              revocationAttempts: 0,
              revocationNextAttemptAt: new Date(),
              revocationLastError: null
            }
          });
        });
      }

      if (!inviteRevoked || !entryResolved) {
        await enqueueProjectOwnerNotification({
          projectId,
          dedupeKey: "security:invite-mismatch:" + grant.id + ":" + newMember.user.id,
          eventType: "access_security_issue",
          messageTextEn: `⚠️ An attempt was made to join using another user's invite link. Destination: ${"title" in ctx.chat ? ctx.chat.title : String(ctx.chat.id)}. Telegram user ID: ${newMember.user.id}. Invite revocation or user removal could not be completed; review is required.`,
          messageText:
            "⚠️ Попытка вступления по чужой ссылке в проекте. Площадка: " +
            ("title" in ctx.chat ? ctx.chat.title : String(ctx.chat.id)) +
            ". Telegram ID вошедшего пользователя: " + newMember.user.id +
            ". Отзыв ссылки или удаление пользователя не удалось полностью — требуется проверка."
        }).catch(() => undefined);
      }

      if (inviteRevoked) {
        // The used invite link is revoked, but the buyer's underlying chat
        // permission remains valid. Rotate the credential without toggling the
        // per-chat authorization flag.
        const permissionReset = await prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe(
            'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
            grant.subscriptionId
          );
          await tx.$queryRawUnsafe(
            'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "id" = $1 FOR UPDATE',
            grant.id
          );
          const [currentSubscription, currentGrant] = await Promise.all([
            tx.subscription.findUnique({
              where: { id: grant.subscriptionId },
              select: { customerId: true, status: true, startsAt: true, endsAt: true }
            }),
            tx.subscriptionAccessGrant.findUnique({
              where: { id: grant.id },
              select: { id: true, inviteLink: true, revokedAt: true, joinedAt: true }
            })
          ]);
          if (!currentSubscription || !currentGrant) return false;
          await lockSubscriptionAccessScope(tx, currentSubscription.customerId, grant.connectedChatId);
          if (
            currentGrant.inviteLink !== inviteLink ||
            currentGrant.joinedAt !== null ||
            !isSubscriptionAccessPermissionActive({
              subscriptionStatus: currentSubscription.status,
              subscriptionStartsAt: currentSubscription.startsAt,
              subscriptionEndsAt: currentSubscription.endsAt,
              grantRevokedAt: currentGrant.revokedAt
            })
          ) return false;

          const updated = await tx.subscriptionAccessGrant.updateMany({
            where: { id: grant.id, inviteLink, revokedAt: null },
            data: { inviteLink: "", expiresAt: new Date(0), joinedAt: null }
          });
          if (updated.count !== 1) return false;

          // The consumed credential has been invalidated and the permission is
          // still active. Queue a replacement generation atomically so recovery
          // does not depend solely on this webhook process staying alive.
          await requestSubscriptionAccessReconciliation(
            tx,
            currentSubscription.customerId,
            [grant.connectedChatId],
            new Date()
          );
          return true;
        });

        if (permissionReset) {
          const freshAccess = await deliverSubscriptionAccess(projectBot, grant.subscriptionId);
          if (freshAccess.links.length > 0) {
            await projectBot.api.sendMessage(
              Number(grant.subscription.customer.telegramUserId),
              (grant.subscription.customer.interfaceLocale === "en" ? "It appears that your personal invite link was used by another account. A new invite link has been created:\n" : "Похоже, ваша персональная ссылка была использована другим аккаунтом. Создана новая ссылка для вступления:\n") +
              freshAccess.links.join("\n")
            ).catch(() => undefined);
          }
        }
      }
      await saveCursor();
      return;
    }

    const membershipTransition = await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(
        'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
        grant.subscriptionId
      );
      await tx.$queryRawUnsafe(
        'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "id" = $1 FOR UPDATE',
        grant.id
      );
      const [currentSubscription, currentGrant] = await Promise.all([
        tx.subscription.findUnique({
          where: { id: grant.subscriptionId },
          select: {
            customerId: true,
            status: true,
            startsAt: true,
            endsAt: true
          }
        }),
        tx.subscriptionAccessGrant.findUnique({
          where: { id: grant.id },
          select: { inviteLink: true, joinedAt: true, revokedAt: true, revocationReason: true }
        })
      ]);
      if (!currentSubscription || !currentGrant || currentGrant.inviteLink !== inviteLink) {
        return { removeMember: false, shouldRevokeInvite: true };
      }

      // Serialize join confirmation with expiry, payment renewal and other
      // subscription grants for this buyer/chat.
      await lockSubscriptionAccessScope(tx, currentSubscription.customerId, grant.connectedChatId);

      const permissionActive = isSubscriptionAccessPermissionActive({
        subscriptionStatus: currentSubscription.status,
        subscriptionStartsAt: currentSubscription.startsAt,
        subscriptionEndsAt: currentSubscription.endsAt,
        grantRevokedAt: currentGrant.revokedAt
      });
      if (permissionActive) {
        if (currentGrant.joinedAt === null) {
          await tx.subscriptionAccessGrant.updateMany({
            where: { id: grant.id, inviteLink, joinedAt: null, revokedAt: null },
            data: { joinedAt: new Date() }
          });
        }
        return { removeMember: false, shouldRevokeInvite: false };
      }

      // A different active subscription may still authorize this user in the same
      // chat. A stale/revoked link cannot create that right, but it also must not
      // eject a member who is covered by another current entitlement.
      const otherActiveGrant = await tx.subscriptionAccessGrant.findFirst({
        where: {
          id: { not: grant.id },
          connectedChatId: grant.connectedChatId,
          revokedAt: null,
          subscription: {
            id: { not: grant.subscriptionId },
            projectId,
            customerId: currentSubscription.customerId,
            status: "ACTIVE",
            AND: [
              { OR: [{ startsAt: null }, { startsAt: { lte: new Date() } }] },
              { OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] }
            ]
          }
        },
        select: { id: true }
      });
      return {
        removeMember: !otherActiveGrant,
        shouldRevokeInvite: true
      };
    });

    if (membershipTransition.shouldRevokeInvite) {
      let inviteRevoked = false;
      try {
        await projectBot.api.revokeChatInviteLink(ctx.chat.id, inviteLink);
        inviteRevoked = true;
      } catch (error) {
        inviteRevoked = isTelegramInviteAlreadyRevoked(error);
        if (!inviteRevoked) {
          await recordSubscriptionAccessRevocationFailure(
            grant.subscriptionId,
            grant.id,
            "INVITE_REVOKE_FAILED",
            new Date(),
            undefined,
            inviteLink
          );
          console.error(
            "Could not revoke an invite used without a current access permission:",
            error instanceof Error ? error.name : "UnknownError"
          );
        }
      }

      if (inviteRevoked) {
        await prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe(
            'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
            grant.subscriptionId
          );
          await tx.$queryRawUnsafe(
            'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "id" = $1 FOR UPDATE',
            grant.id
          );
          await tx.subscriptionAccessGrant.updateMany({
            where: { id: grant.id, inviteLink },
            data: {
              inviteLink: "",
              expiresAt: new Date(0),
              revocationAttempts: 0,
              revocationNextAttemptAt: new Date(),
              revocationLastError: null
            }
          });
        });
      }
    }

    if (membershipTransition.removeMember) {
      // Re-check under the same locks immediately before ejecting the user. An
      // explicit manual re-grant or a second active subscription may have won
      // after the stale invite was first classified.
      const stillUnauthorized = await prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(
          'SELECT "id" FROM "Subscription" WHERE "id" = $1 FOR UPDATE',
          grant.subscriptionId
        );
        await tx.$queryRawUnsafe(
          'SELECT "id" FROM "SubscriptionAccessGrant" WHERE "id" = $1 FOR UPDATE',
          grant.id
        );
        const [currentSubscription, currentGrant] = await Promise.all([
          tx.subscription.findUnique({
            where: { id: grant.subscriptionId },
            select: { customerId: true, status: true, startsAt: true, endsAt: true }
          }),
          tx.subscriptionAccessGrant.findUnique({
            where: { id: grant.id },
            select: { revokedAt: true }
          })
        ]);
        if (!currentSubscription || !currentGrant) return true;
        if (isSubscriptionAccessPermissionActive({
          subscriptionStatus: currentSubscription.status,
          subscriptionStartsAt: currentSubscription.startsAt,
          subscriptionEndsAt: currentSubscription.endsAt,
          grantRevokedAt: currentGrant.revokedAt
        })) return false;

        const otherActiveGrant = await tx.subscriptionAccessGrant.findFirst({
          where: {
            id: { not: grant.id },
            connectedChatId: grant.connectedChatId,
            revokedAt: null,
            subscription: {
              id: { not: grant.subscriptionId },
              projectId,
              customerId: currentSubscription.customerId,
              status: "ACTIVE",
              AND: [
                { OR: [{ startsAt: null }, { startsAt: { lte: new Date() } }] },
                { OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] }
              ]
            }
          },
          select: { id: true }
        });
        return !otherActiveGrant;
      });

      if (stillUnauthorized) {
        await enqueueProjectOwnerNotification({
          projectId,
          dedupeKey: "security:stale-invite-entry:" + grant.id + ":" + newMember.user.id,
          eventType: "access_security_issue",
          messageTextEn: `⚠️ A user attempted to join using an invitation without active access permission. Destination: ${"title" in ctx.chat ? ctx.chat.title : String(ctx.chat.id)}. Telegram user ID: ${newMember.user.id}. User removal could not be confirmed; manual review is required.`,
          messageText:
            "⚠️ Пользователь попытался войти по приглашению без действующего права доступа. Площадка: " +
            ("title" in ctx.chat ? ctx.chat.title : String(ctx.chat.id)) +
            ". Telegram ID: " + newMember.user.id +
            ". Не удалось подтвердить удаление пользователя — требуется ручная проверка."
        }).catch(() => undefined);
      }
    }
    await saveCursor();
  });

  await projectBot.init();
  await projectBot.handleUpdate(update);
}
