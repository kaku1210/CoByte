import type { CoordinatorStrategy } from "@cobyte/contracts";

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
    CoordinatorStrategy,
    Readonly<Partial<Record<SupportedLocaleKey, string>>> & { readonly en: string }
  >
> = {
  off: {
    en: "Collaboration strategy switched to Normal chat. Finish any in-progress step cleanly and handle subsequent steps directly without starting new delegations or stage relays.",
    zh: "协作策略已切换为「普通聊天」。请平稳收尾当前进行中的步骤，后续工作由当前主会话直接处理，不再发起新的分工或模型接力。",
    de: "Die Zusammenarbeitsstrategie wurde auf Normaler Chat umgestellt. Schließe laufende Schritte sauber ab und bearbeite weitere Schritte direkt ohne neue Delegationen oder Modellwechsel.",
    es: "La estrategia de colaboración cambió a Chat normal. Finaliza limpiamente cualquier paso en curso y atiende los siguientes pasos directamente sin nuevas delegaciones ni relevos de modelo.",
    fr: "La stratégie de collaboration est passée en Discussion normale. Terminez proprement l'étape en cours et traitez la suite directement sans nouvelle délégation ni relais de modèle.",
    ja: "コラボレーション戦略が「通常チャット」に切り替わりました。進行中の作業をきれいに完了し、以降のステップは新しい委任やモデルリレーを行わず直接対応してください。",
    ko: "협업 전략이 일반 채팅으로 전환되었습니다. 진행 중인 단계를 깔끔하게 마무리하고, 이후 단계는 새 위임이나 모델 릴레이 없이 직접 처리하세요.",
    "pt-BR":
      "A estratégia de colaboração mudou para Chat normal. Conclua a etapa em andamento com segurança e trate os próximos passos diretamente sem novas delegações ou revezamentos de modelo.",
    ru: "Стратегия совместной работы переключена на Обычный чат. Аккуратно завершите текущий шаг и выполняйте дальнейшие шаги напрямую без новых делегирований и смены модели.",
    sv: "Samarbetsstrategin har ändrats till Vanlig chatt. Avsluta pågående steg snyggt och hantera efterföljande steg direkt utan nya delegeringar eller modellbyten.",
  },
  auto: {
    en: "Collaboration strategy switched to Auto. At the next safe handoff boundary, choose among direct completion, model relay, background split, or split + relay based on acceptance criteria and constraints.",
    zh: "协作策略已切换为「自动」。请在下一个安全交接点按验收标准与约束，在直接完成、模型接力、后台分工、分工＋接力之间选择合适路线。",
    de: "Die Zusammenarbeitsstrategie wurde auf Automatisch umgestellt. Wähle am nächsten sicheren Übergabepunkt anhand der Abnahmekriterien zwischen direkter Bearbeitung, Modell-Staffel, Hintergrund-Aufteilung oder Aufteilung + Staffel.",
    es: "La estrategia de colaboración cambió a Automático. En el próximo punto seguro de entrega, elige entre resolución directa, relevo de modelo, división en segundo plano o división + relevo según los criterios de aceptación.",
    fr: "La stratégie de collaboration est passée en Automatique. Au prochain point de passage sûr, choisissez entre exécution directe, relais de modèle, répartition en arrière-plan ou répartition + relais selon les critères d'acceptation.",
    ja: "コラボレーション戦略が「自動」に切り替わりました。次の安全な引き継ぎ境界で、受け入れ基準と制約に基づき直接完了・モデルリレー・バックグラウンド分担・分担＋リレーから最適な経路を選んでください。",
    ko: "협업 전략이 자동으로 전환되었습니다. 다음 안전한 인계 시점에 인수 기준과 제약 조건에 따라 직접 완료, 모델 릴레이, 백그라운드 분업, 분업+릴레이 중 적합한 경로를 선택하세요.",
    "pt-BR":
      "A estratégia de colaboração mudou para Automático. No próximo ponto seguro de passagem, escolha entre conclusão direta, revezamento de modelo, divisão em segundo plano ou divisão + revezamento conforme os critérios de aceitação.",
    ru: "Стратегия совместной работы переключена на Авто. На следующей безопасной границе передачи выберите прямое выполнение, эстафету моделей, фоновое разделение или разделение + эстафету с учетом критериев приемки.",
    sv: "Samarbetsstrategin har ändrats till Automatisk. Vid nästa säkra överlämningspunkt, välj mellan direkt slutförande, modellstafett, bakgrundsuppdelning eller uppdelning + stafett utifrån acceptanskriterierna.",
  },
  model_relay: {
    en: "Collaboration strategy switched to Model relay. Keep the plan and final verification in this main chat, and hand off sequential implementation stages to the pinned execution model at the next safe boundary.",
    zh: "协作策略已切换为「模型接力」。请在本主会话保留方案与最终验收，在下一个安全阶段边界将顺序实施移交给已配置的执行模型。",
    de: "Die Zusammenarbeitsstrategie wurde auf Modell-Staffel umgestellt. Behalte Planung und Endabnahme im Hauptchat und übergib sequenzielle Umsetzungsschritte am nächsten sicheren Übergabepunkt an das konfigurierte Ausführungsmodell.",
    es: "La estrategia de colaboración cambió a Relevo de modelo. Mantén el plan y la verificación final en este chat principal y entrega las etapas secuenciales de implementación al modelo de ejecución fijado en el próximo límite seguro.",
    fr: "La stratégie de collaboration est passée en Relais de modèle. Conservez le plan et la validation finale dans ce fil principal et confiez les étapes séquentielles d'implémentation au modèle d'exécution défini au prochain point sûr.",
    ja: "コラボレーション戦略が「モデルリレー」に切り替わりました。計画と最終検証はこのメインチャットで保持し、次の安全な区切りで順次実装ステージを設定済みの実行モデルへ引き継いでください。",
    ko: "협업 전략이 모델 릴레이로 전환되었습니다. 계획과 최종 검증은 이 메인 채팅에서 유지하고, 다음 안전한 경계에서 순차 구현 단계를 지정된 실행 모델로 인계하세요.",
    "pt-BR":
      "A estratégia de colaboração mudou para Revezamento de modelo. Mantenha o plano e a verificação final neste chat principal e transfira as etapas sequenciais de implementação para o modelo de execução definido no próximo limite seguro.",
    ru: "Стратегия совместной работы переключена на Эстафету моделей. Сохраните план и финальную приемку в этом основном чате и передайте последовательные этапы реализации закрепленной модели на следующей безопасной границе.",
    sv: "Samarbetsstrategin har ändrats till Modellstafett. Behåll plan och slutverifiering i huvudchatten och lämna över sekventiella genomförandesteg till den fästa exekveringsmodellen vid nästa säkra gräns.",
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
  split_and_relay: {
    en: "Collaboration strategy switched to Split + relay. Delegate independent workstreams in parallel, and use in-branch model relay only for branches with both complex design trade-offs and long routine implementation.",
    zh: "协作策略已切换为「分工＋接力」。请并行派发独立分支，仅对同时包含复杂设计取舍和较长常规实施的分支启用分支内模型接力。",
    de: "Die Zusammenarbeitsstrategie wurde auf Aufteilung + Staffel umgestellt. Delegiere unabhängige Arbeitsstränge parallel und nutze eine Zweig-interne Modell-Staffel nur für Zweige mit schwierigen Entwurfsentscheidungen und langer Routineumsetzung.",
    es: "La estrategia de colaboración cambió a División + relevo. Delega frentes independientes en paralelo y utiliza relevo de modelo interno solo en ramas que combinen decisiones complejas de diseño con implementación rutinaria extensa.",
    fr: "La stratégie de collaboration est passée en Répartition + relais. Déléguez les volets indépendants en parallèle et n'utilisez le relais de modèle interne que pour les branches combinant choix de conception complexes et longue implémentation courante.",
    ja: "コラボレーション戦略が「分担＋リレー」に切り替わりました。独立した作業を並列委任し、高度な設計判断と長い定型実装の両方を伴うブランチのみブランチ内モデルリレーを使用してください。",
    ko: "협업 전략이 분업 + 릴레이로 전환되었습니다. 독립 작업 스트림을 병렬 위임하고, 복잡한 설계 판단과 긴 일상 구현을 모두 포함하는 브랜치에만 브랜치 내 모델 릴레이를 사용하세요.",
    "pt-BR":
      "A estratégia de colaboração mudou para Divisão + revezamento. Delegue frentes independentes em paralelo e use o revezamento de modelo interno apenas nos ramos que combinem decisões complexas de design e implementação rotineira longa.",
    ru: "Стратегия совместной работы переключена на Разделение + эстафета. Делегируйте независимые ветви параллельно и применяйте эстафету моделей внутри ветви только там, где сочетаются сложные проектные решения и длительная рутинная реализация.",
    sv: "Samarbetsstrategin har ändrats till Uppdelning + stafett. Delegera oberoende arbetsflöden parallellt och använd modellstafett inom grenen endast för grenar med både svåra designval och långt rutinmässigt genomförande.",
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
  const table = PRESET_SWITCH_INSTRUCTIONS[strategy];
  return table[locale] ?? table.en;
}
