import { prisma } from "@subpilot/database";
import {
  evaluateWorkspacePlanLimit,
  parseWorkspacePlanFeatureConfig,
  type WorkspacePlanFeatureConfig,
  type WorkspaceLimitDecision
} from "./workspace-plan-limits.js";

export interface WorkspaceProjectQuotaUsage {
  id: string;
  name: string;
  plans: number;
  connectedChats: number;
  plansDecision?: WorkspaceLimitDecision;
  connectedChatsDecision?: WorkspaceLimitDecision;
}

export interface WorkspaceBillingOverview {
  workspaceName: string;
  usage: {
    projects: number;
    members: number;
    projectsDecision?: WorkspaceLimitDecision;
    membersDecision?: WorkspaceLimitDecision;
    projectUsage: WorkspaceProjectQuotaUsage[];
  };
  billing: null | {
    status: string;
    currentPeriodEnd: Date | null;
    plan: {
      code: string;
      title: string;
      price: string;
      currency: string;
      billingPeriodDays: number;
      isActive: boolean;
    };
    configuration: "valid" | "invalid";
    featureConfig?: WorkspacePlanFeatureConfig;
  };
}

const BILLING_STATUS_LABELS: Record<string, string> = {
  TRIALING: "пробный период",
  ACTIVE: "активен",
  PAST_DUE: "есть задолженность",
  CANCELLED: "отменён",
  EXPIRED: "истёк"
};

function usageLabel(usage: number, limit: number | null, en: boolean): string {
  if (limit === null) return `${usage} / ${en ? "unlimited" : "без ограничений"}`;
  if (limit === 0) return `${usage} / ${en ? "disabled (0)" : "отключено (0)"}`;
  return `${usage} / ${limit}`;
}

/**
 * Loads the currently assigned platform plan and live usage for one workspace.
 * Projects count only non-archived projects; plan and chat quotas are evaluated
 * separately for every project, never summed across the workspace.
 */
export async function getWorkspaceBillingOverview(
  workspaceId: string
): Promise<WorkspaceBillingOverview | null> {
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      name: true,
      _count: { select: { members: true } },
      projects: {
        where: { status: { not: "ARCHIVED" } },
        select: {
          id: true,
          name: true,
          plans: {
            where: { status: "ACTIVE" },
            select: { id: true }
          },
          chats: {
            where: { isActive: true },
            select: { id: true }
          }
        }
      },
      billing: {
        include: { platformPlan: true }
      }
    }
  });

  if (!workspace) return null;

  const projectUsage: WorkspaceProjectQuotaUsage[] = workspace.projects.map((project) => ({
    id: project.id,
    name: project.name,
    plans: project.plans.length,
    connectedChats: project.chats.length
  }));

  const usage: WorkspaceBillingOverview["usage"] = {
    projects: workspace.projects.length,
    members: workspace._count.members,
    projectUsage
  };

  if (!workspace.billing) {
    return {
      workspaceName: workspace.name,
      usage,
      billing: null
    };
  }

  let featureConfig: WorkspacePlanFeatureConfig | undefined;
  let configuration: "valid" | "invalid" = "valid";
  try {
    featureConfig = parseWorkspacePlanFeatureConfig(workspace.billing.platformPlan.features);
  } catch {
    configuration = "invalid";
  }

  if (featureConfig) {
    usage.projectsDecision = evaluateWorkspacePlanLimit(
      featureConfig,
      "projects",
      usage.projects
    );
    usage.membersDecision = evaluateWorkspacePlanLimit(
      featureConfig,
      "members",
      usage.members
    );
    for (const project of projectUsage) {
      project.plansDecision = evaluateWorkspacePlanLimit(
        featureConfig,
        "plansPerProject",
        project.plans
      );
      project.connectedChatsDecision = evaluateWorkspacePlanLimit(
        featureConfig,
        "connectedChatsPerProject",
        project.connectedChats
      );
    }
  }

  return {
    workspaceName: workspace.name,
    usage,
    billing: {
      status: workspace.billing.status,
      currentPeriodEnd: workspace.billing.currentPeriodEnd,
      plan: {
        code: workspace.billing.platformPlan.code,
        title: workspace.billing.platformPlan.title,
        price: workspace.billing.platformPlan.price.toString(),
        currency: workspace.billing.platformPlan.currency,
        billingPeriodDays: workspace.billing.platformPlan.billingPeriodDays,
        isActive: workspace.billing.platformPlan.isActive
      },
      configuration,
      ...(featureConfig ? { featureConfig } : {})
    }
  };
}

function quotaDisplay(
  usage: number,
  decision: WorkspaceLimitDecision | undefined,
  en: boolean
): string {
  return decision ? usageLabel(usage, decision.limit, en) : String(usage);
}

/** Formats a billing overview for the private control-bot workspace screen. */
export function formatWorkspaceBillingOverview(
  overview: WorkspaceBillingOverview,
  locale: "ru" | "en" = "ru"
): string {
  const en = locale === "en";
  const lines = [
    `${en ? "💳 Workspace plan for" : "💳 Тариф пространства"} «${overview.workspaceName}»`,
    ""
  ];

  if (!overview.billing) {
    lines.push(
      en ? "No platform plan has been assigned." : "Тариф платформы пока не назначен.",
      en ? "Current usage is shown for reference. Plan limits do not apply yet." : "Текущее использование ресурсов отображается справочно; лимиты тарифа ещё не применяются.",
      ""
    );
  } else {
    const billing = overview.billing;
    const periodExpired = billing.currentPeriodEnd !== null && billing.currentPeriodEnd.getTime() <= Date.now();
    const effectiveStatus = periodExpired && ["ACTIVE", "TRIALING"].includes(billing.status) ? "EXPIRED" : billing.status;
    lines.push(
      `${en ? "Plan:" : "План:"} ${billing.plan.title} (${billing.plan.code})`,
      `${en ? "Price:" : "Стоимость:"} ${billing.plan.price} ${billing.plan.currency} ${en ? "per" : "за"} ${billing.plan.billingPeriodDays} ${en ? "days" : "дн."}`,
      `${en ? "Subscription status" : "Статус подписки"}: ${en ? effectiveStatus.toLowerCase().replaceAll("_", " ") : BILLING_STATUS_LABELS[effectiveStatus] ?? effectiveStatus.toLowerCase()}`
    );
    if (!billing.plan.isActive) lines.push(en ? "⚠️ This plan is disabled in the catalogue." : "⚠️ План выключен в каталоге.");
    if (billing.currentPeriodEnd) {
      lines.push(
        `${en ? "Period ends" : "Окончание периода"}: ${billing.currentPeriodEnd.toLocaleDateString(en ? "en-GB" : "ru-RU", { timeZone: "UTC" })}`
      );
    }
    if (billing.configuration === "invalid") {
      lines.push(
        "",
        en ? "⚠️ Plan limits are misconfigured. Contact support for details." : "⚠️ Конфигурация лимитов тарифа некорректна. Показать лимиты невозможно; обратитесь к поддержке."
      );
    }
    lines.push("");
  }

  lines.push(
    en ? "Workspace usage:" : "Использование пространства:",
    `${en ? "• Projects:" : "• Проекты:"} ${quotaDisplay(overview.usage.projects, overview.usage.projectsDecision, en)}`,
    `${en ? "• Members (including the owner):" : "• Участники (включая владельца):"} ${quotaDisplay(overview.usage.members, overview.usage.membersDecision, en)}`,
    "",
    en ? "Usage by project:" : "Использование по проектам:"
  );

  if (overview.usage.projectUsage.length === 0) {
    lines.push(en ? "• No active projects yet." : "• Активных проектов пока нет.");
  } else {
    for (const project of overview.usage.projectUsage) {
      lines.push(
        `• ${project.name}`,
        `${en ? "  Creator plans:" : "  Тарифы авторов:"} ${quotaDisplay(project.plans, project.plansDecision, en)}`,
        `${en ? "  Connected chats:" : "  Активные площадки:"} ${quotaDisplay(project.connectedChats, project.connectedChatsDecision, en)}`
      );
    }
  }

  return lines.join("\n");
}
