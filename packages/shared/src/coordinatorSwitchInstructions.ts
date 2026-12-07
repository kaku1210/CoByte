import {
  normalizeCoordinatorStrategy,
  type CoordinatorReviewMode,
  type CoordinatorStrategy,
  type SelectableCoordinatorStrategy,
} from "@cobyte/contracts";

type SupportedLocaleKey = "en" | "de" | "es" | "fr" | "ja" | "ko" | "pt-BR" | "ru" | "sv" | "zh";

function normalizeLocaleKey(locale: string | null | undefined): SupportedLocaleKey {
  if (!locale) return "en";
  const normalized = locale.trim().toLowerCase().replaceAll("_", "-");
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("de")) return "de";
  if (normalized.startsWith("es")) return "es";
  if (normalized.startsWith("fr")) return "fr";
  if (normalized.startsWith("ja")) return "ja";
  if (normalized.startsWith("ko")) return "ko";
  if (normalized.startsWith("pt")) return "pt-BR";
  if (normalized.startsWith("ru")) return "ru";
  if (normalized.startsWith("sv")) return "sv";
  return "en";
}

const PRESET_SWITCH_INSTRUCTIONS: Readonly<
  Record<
    SelectableCoordinatorStrategy,
    Readonly<Partial<Record<SupportedLocaleKey, string>>> & { readonly en: string }
  >
> = {
  off: {
    en: "Collaboration strategy switched to Normal chat. Finish any in-progress step cleanly and handle subsequent steps directly without starting new delegations.",
    zh: "协作策略已切换为「普通聊天」。请平稳收尾当前进行中的步骤，后续工作由当前主会话直接处理，不再发起新的分工。",
    de: "Die Zusammenarbeitsstrategie wurde auf Normaler Chat umgestellt. Schließe laufende Schritte sauber ab und bearbeite weitere Schritte direkt ohne neue Delegationen.",
    es: "La estrategia de colaboración cambió a Chat normal. Finaliza limpiamente cualquier paso en curso y atiende los siguientes pasos directamente sin nuevas delegaciones.",
    fr: "La stratégie de collaboration est passée en Discussion normale. Terminez proprement l'étape en cours et traitez la suite directement sans nouvelle délégation.",
    ja: "コラボレーション戦略が「通常チャット」に切り替わりました。進行中の作業をきれいに完了し、以降のステップは新しい委任を行わず直接対応してください。",
    ko: "협업 전략이 일반 채팅으로 전환되었습니다. 진행 중인 단계를 깔끔하게 마무리하고, 이후 단계는 새 위임 없이 직접 처리하세요.",
    "pt-BR":
      "A estratégia de colaboração mudou para Chat normal. Conclua a etapa em andamento com segurança e trate os próximos passos diretamente sem novas delegações.",
    ru: "Стратегия совместной работы переключена на Обычный чат. Аккуратно завершите текущий шаг и выполняйте дальнейшие шаги напрямую без новых делегирований.",
    sv: "Samarbetsstrategin har ändrats till Vanlig chatt. Avsluta pågående steg snyggt och hantera efterföljande steg direkt utan nya delegeringar.",
  },
  auto: {
    en: "Collaboration strategy switched to Auto. At the next safe handoff boundary, choose direct completion for quick small steps or background split via delegate_task for multi-file or specialist work.",
    zh: "协作策略已切换为「自动」。请在下一个安全交接点按任务复杂度决定：简单小步直接完成，多文件或专项任务通过 delegate_task 后台分工。",
    de: "Die Zusammenarbeitsstrategie wurde auf Automatisch umgestellt. Wähle am nächsten sicheren Übergabepunkt direkte Bearbeitung für kleine Schritte oder Hintergrund-Aufteilung per delegate_task für größere oder spezialisierte Arbeit.",
    es: "La estrategia de colaboración cambió a Automático. En el próximo punto seguro, elige resolución directa para pasos pequeños o división en segundo plano vía delegate_task para trabajo multifichero o especializado.",
    fr: "La stratégie de collaboration est passée en Automatique. Au prochain point sûr, choisissez l'exécution directe pour les petits pas ou la répartition en arrière-plan via delegate_task pour les tâches complexes ou spécialisées.",
    ja: "コラボレーション戦略が「自動」に切り替わりました。次の安全な境界で、小さな作業は直接完了し、複数ファイルや専門作業は delegate_task でバックグラウンド分担してください。",
    ko: "협업 전략이 자동으로 전환되었습니다. 다음 안전한 시점에 간단한 작업은 직접 처리하고, 다중 파일 또는 전문 작업은 delegate_task로 백그라운드 분업하세요.",
    "pt-BR":
      "A estratégia de colaboração mudou para Automático. No próximo ponto seguro, escolha conclusão direta para passos pequenos ou divisão em segundo plano via delegate_task para tarefas maiores ou especializadas.",
    ru: "Стратегия совместной работы переключена на Авто. На следующей безопасной границе выполняйте небольшие шаги напрямую, а сложные или профильные задачи делегируйте через delegate_task.",
    sv: "Samarbetsstrategin har ändrats till Automatisk. Vid nästa säkra punkt, gör små steg direkt eller använd bakgrundsuppdelning via delegate_task för större eller specialiserat arbete.",
  },
  background_split: {
    en: "Collaboration strategy switched to Background split. At the next safe boundary, split independently verifiable workstreams with non-overlapping write paths into delegated background tasks and verify their evidence here.",
    zh: "协作策略已切换为「后台分工」。请在下一个安全交接点，将可独立验收且写入范围不冲突的工作流拆分为后台子任务派发，并在本会话验收其证据。",
    de: "Die Zusammenarbeitsstrategie wurde auf Hintergrund-Aufteilung umgestellt. Teile am nächsten sicheren Punkt unabhängig prüfbare Teilaufgaben ohne überschneidende Schreibpfade in delegierte Hintergrundaufgaben auf und prüfe ihre Nachweise hier.",
    es: "La estrategia de colaboración cambió a División en segundo plano. En el próximo límite seguro, divide los flujos verificables de forma independiente sin conflictos de escritura en tareas delegadas en segundo plano y verifica aquí sus evidencias.",
    fr: "La stratégie de collaboration est passée en Répartition en arrière-plan. Au prochain point sûr, divisez les volets vérifiables indépendamment sans conflit d'écriture en tâches déléguées en arrière-plan et validez leurs preuves ici.",
    ja: "コラボレーション戦略が「バックグラウンド分担」に切り替わりました。次の安全な区切りで、独立検証可能かつ書き込み範囲が重複しない作業をバックグラウンドの委任タスクに分割し、ここで証跡を検証してください。",
    ko: "협업 전략이 백그라운드 분업으로 전환되었습니다. 다음 안전한 경계에서 쓰기 경로가 겹치지 않고 독립 검증 가능한 작업 스트림을 백그라운드 위임 작업으로 분할하고 여기에서 증빙을 검증하세요.",
    "pt-BR":
      "A estratégia de colaboração mudou para Divisão em segundo plano. No próximo limite seguro, divida frentes verificáveis de forma independente e sem sobreposição de escrita em tarefas delegadas em segundo plano e valide as evidências aqui.",
    ru: "Стратегия совместной работы переключена на Фоновое разделение. На следующей безопасной границе разделите независимо проверяемые направления без пересечения путей записи на фоновые делегированные задачи и проверьте их доказательства здесь.",
    sv: "Samarbetsstrategin har ändrats till Bakgrundsuppdelning. Vid nästa säkra gräns, dela upp oberoende verifierbara arbetsflöden utan överlappande skrivsökvägar i delegerade bakgrundsuppgifter och verifiera deras bevis här.",
  },
};

/**
 * Returns the localized short mid-run steering instruction for a collaboration strategy switch,
 * using the initiating client's active locale with per-entry fallback to English.
 */
export function resolveCoordinatorSwitchPresetInstruction(
  strategy: CoordinatorStrategy,
  clientLocale?: string | null | undefined,
): string {
  const locale = normalizeLocaleKey(clientLocale);
  const normalizedStrategy = normalizeCoordinatorStrategy(strategy);
  const table = PRESET_SWITCH_INSTRUCTIONS[normalizedStrategy];
  return table[locale] ?? table.en;
}

const REVIEW_MODE_NAMES: Readonly<
  Record<
    CoordinatorReviewMode,
    Readonly<Partial<Record<SupportedLocaleKey, string>>> & { readonly en: string }
  >
> = {
  auto: {
    en: "Auto",
    zh: "自动",
    de: "Automatisch",
    es: "Automático",
    fr: "Automatique",
    ja: "自動",
    ko: "자동",
    "pt-BR": "Automático",
    ru: "Авто",
    sv: "Automatisk",
  },
  off: {
    en: "Off",
    zh: "关闭",
    de: "Aus",
    es: "Desactivado",
    fr: "Désactivé",
    ja: "オフ",
    ko: "끄기",
    "pt-BR": "Desativado",
    ru: "Выкл.",
    sv: "Av",
  },
  single_turn: {
    en: "Single-pass review",
    zh: "单次评审",
    de: "Einzelprüfung",
    es: "Revisión de una pasada",
    fr: "Revue en un passage",
    ja: "単発レビュー",
    ko: "단일 패스 리뷰",
    "pt-BR": "Revisão de passagem única",
    ru: "Однопроходная проверка",
    sv: "Engångsgranskning",
  },
  deep: {
    en: "Deep review",
    zh: "深度评审",
    de: "Tiefenprüfung",
    es: "Revisión profunda",
    fr: "Revue approfondie",
    ja: "詳細レビュー",
    ko: "심층 리뷰",
    "pt-BR": "Revisão profunda",
    ru: "Глубокая проверка",
    sv: "Djupgranskning",
  },
};

const REVIEW_POLICY_SWITCH_TEMPLATES: Readonly<
  Partial<Record<SupportedLocaleKey, (plan: string, delivery: string) => string>>
> & { readonly en: (plan: string, delivery: string) => string } = {
  en: (plan, delivery) =>
    `AI Review policy updated: At design sign-off = ${plan}; Before feature delivery = ${delivery}. Apply this to your next pending review decision without restarting any in-flight review attempt.`,
  zh: (plan, delivery) =>
    `AI 评审策略已更新：设计确认时 = ${plan}；功能交付前 = ${delivery}。请将此更新应用于下一次待决评审，不要打断正在进行的评审请求。`,
  de: (plan, delivery) =>
    `KI-Prüfungsrichtlinie aktualisiert: Bei Entwurfsfreigabe = ${plan}; Vor Funktionsübergabe = ${delivery}. Wende dies bei der nächsten ausstehenden Prüfentscheidung an, ohne laufende Prüfungen neu zu starten.`,
  es: (plan, delivery) =>
    `Política de revisión de IA actualizada: En la aprobación del diseño = ${plan}; Antes de la entrega de la función = ${delivery}. Aplica esto en tu próxima decisión de revisión pendiente sin reiniciar intentos en curso.`,
  fr: (plan, delivery) =>
    `Politique de revue IA mise à jour : À la validation du design = ${plan} ; Avant la livraison de la fonctionnalité = ${delivery}. Appliquez ceci à la prochaine décision de revue en attente sans relancer une revue en cours.`,
  ja: (plan, delivery) =>
    `AIレビュー方針が更新されました：設計承認時 = ${plan}、機能納品前 = ${delivery}。進行中のレビューを再起動せず、次の未決定のレビュー判断から適用してください。`,
  ko: (plan, delivery) =>
    `AI 리뷰 정책이 업데이트되었습니다: 설계 승인 시 = ${plan}; 기능 전달 전 = ${delivery}. 진행 중인 리뷰 시도를 재시작하지 말고 다음 대기 중인 리뷰 결정에 적용하세요.`,
  "pt-BR": (plan, delivery) =>
    `Política de revisão por IA atualizada: Na aprovação do design = ${plan}; Antes da entrega do recurso = ${delivery}. Aplique isso à próxima decisão de revisão pendente sem reiniciar tentativas em andamento.`,
  ru: (plan, delivery) =>
    `Политика ИИ-проверки обновлена: При утверждении дизайна = ${plan}; Перед сдачей функции = ${delivery}. Примените это к следующему ожидающему решению о проверке, не перезапуская текущие попытки.`,
  sv: (plan, delivery) =>
    `AI-granskningspolicy uppdaterad: Vid designgodkännande = ${plan}; Före funktionsleverans = ${delivery}. Tillämpa detta vid nästa väntande granskningsbeslut utan att starta om pågående försök.`,
};

/**
 * Returns the localized short mid-run steering instruction for an AI Review policy change,
 * resolving each label and template with per-string English fallback.
 */
export function resolveAiReviewPolicySwitchInstruction(input: {
  readonly planReview: CoordinatorReviewMode;
  readonly deliveryReview: CoordinatorReviewMode;
  readonly clientLocale?: string | null | undefined;
  readonly customCatalog?: Readonly<Partial<Record<string, string>>> | undefined;
}): string {
  const locale = normalizeLocaleKey(input.clientLocale);
  const planLabel =
    input.customCatalog?.[`mode.${input.planReview}`] ??
    REVIEW_MODE_NAMES[input.planReview][locale] ??
    REVIEW_MODE_NAMES[input.planReview].en;
  const deliveryLabel =
    input.customCatalog?.[`mode.${input.deliveryReview}`] ??
    REVIEW_MODE_NAMES[input.deliveryReview][locale] ??
    REVIEW_MODE_NAMES[input.deliveryReview].en;
  const customTemplate = input.customCatalog?.["policyUpdatedTemplate"];
  if (typeof customTemplate === "string" && customTemplate.trim().length > 0) {
    return customTemplate.replace("{plan}", planLabel).replace("{delivery}", deliveryLabel);
  }
  const formatter = REVIEW_POLICY_SWITCH_TEMPLATES[locale] ?? REVIEW_POLICY_SWITCH_TEMPLATES.en;
  return formatter(planLabel, deliveryLabel);
}
