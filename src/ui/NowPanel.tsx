import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { AgentConfig, AgentState, Conversation, Workspace } from "../shared/types.ts";
import {
  NOW_FETCH_TIMEOUT_MS,
  NOW_STALE_AFTER_MS,
  computeLiveSeconds,
  deriveNowSummary,
  describeFailureBoundary,
  describeSendFacts,
  findMissingLookupTargets,
  formatBudgetPair,
  formatClockTime,
  formatIdleDuration,
  formatNowDocumentTitle,
  formatNowDuration,
  formatStuckThreshold,
  normalizeNowSnapshot,
  resolveNowFreshness,
  resolveOutcomeBadge,
  resolvePhaseBadge,
  resolveSeatLabel,
  resolveTaskSummary,
  resolveWorkspaceLabel,
  sortNowRows,
  type NowContextLookup,
  type NowHealth,
  type NowPendingCard,
  type NowRow,
  type NowSnapshot,
} from "./now-panel-model.ts";
import { NOW_POLL_INTERVAL_MS, NowFetchGeneration, NowPoller } from "./now-panel-poller.ts";

export type NowPanelProps = {
  workspaces: readonly Workspace[];
  conversationsByWorkspace: Readonly<Record<string, readonly Conversation[]>>;
  currentWorkspaceId: string;
  currentWorkspaceAgents: readonly AgentState[];
  currentTaskSummaries: Readonly<Record<string, string>>;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
};

type CachedMetadata = {
  workspacesById: Record<string, string>;
  conversationsByWorkspace: Record<string, Record<string, string>>;
  agentsByWorkspace: Record<string, Record<string, string>>;
};

export type NowPanelContentProps = {
  snapshot: NowSnapshot | null;
  receivedAtMs: number;
  nowMs: number;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  refreshError: string | null;
  lookup: NowContextLookup;
  onManualRefresh: () => void;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
  /** 连续失败次数；>0 时暂停本地秒数并显示失败/过期状态。 */
  consecutiveFailures?: number;
  staleAfterMs?: number;
  offline?: boolean;
};

/** 纯展示视图，便于在单元测试与 SSR 环境直接验证渲染语义。 */
export function NowPanelContent(props: NowPanelContentProps) {
  const {
    snapshot, receivedAtMs, nowMs, loading, refreshing, error, refreshError, lookup,
    consecutiveFailures = 0, staleAfterMs = NOW_STALE_AFTER_MS, offline = false,
  } = props;
  const running = snapshot?.running ?? [];
  const unknown = snapshot?.unknown ?? [];
  const recentAbnormal = snapshot?.recentAbnormal ?? [];
  const pendingCards = snapshot?.pendingCards ?? [];
  const summary = deriveNowSummary(snapshot);
  const stuckThresholdText = formatStuckThreshold(snapshot?.stuckAfterMs ?? 300_000);
  const freshness = snapshot
    ? resolveNowFreshness(receivedAtMs, nowMs, staleAfterMs, consecutiveFailures)
    : { ageMs: null, ageSeconds: null, stale: false, live: false };
  const sortedRunning = sortNowRows(running);
  const lastTrustedAt = snapshot ? new Date(receivedAtMs).toISOString() : null;
  const monitorDegraded = isMonitorDegraded(snapshot?.health);

  return (
    <div className="nowPanel" aria-label="现在看板">
      <div className="nowPanelMeta">
        <span>执行 {summary.executing}</span>
        <span>排队 {summary.queued}</span>
        <span>取消中 {summary.cancelling}</span>
        {summary.stuck > 0 ? <span className="nowMetaStuck">卡住 {summary.stuck}</span> : null}
        <span>等你审批 {summary.pendingApprovalRequests === null ? "未知" : `${summary.pendingApprovalRequests} 项`}</span>
        <span>等你输入 {summary.pendingInputRequests === null ? "未知" : `${summary.pendingInputRequests} 项`}</span>
        <span className={summary.pendingCards > 0 ? "nowMetaPending" : undefined}>待 Muse 裁定 {summary.pendingCards} 张</span>
        <span>重启待核 {summary.unknown}</span>
        <span>近 1 小时异常 {summary.recentAbnormal}</span>
        <span className="nowMetaTime">
          {snapshot ? `最后可信 ${lastTrustedAt ? formatClockTime(lastTrustedAt) : "—"} · 每 5 秒轮询` : "每 5 秒轮询"}
        </span>
        {refreshing ? <span className="graphRefreshing">刷新中…</span> : null}
        <button
          type="button"
          className="graphRefreshBtn"
          onClick={props.onManualRefresh}
          title="立即拉取最新实时状态（挂起请求会被中止并重试）"
        >
          刷新
        </button>
      </div>

      {offline ? (
        <div className="nowBanner stale" role="alert">
          <strong>网络已断开</strong>
          <span>本地秒数已冻结，不与服务端假装同步；恢复网络后自动重试。</span>
        </div>
      ) : freshness.stale && snapshot ? (
        <div className="nowBanner stale" role="alert">
          <strong>数据已过期</strong>
          <span>
            最后可信 {lastTrustedAt ? formatClockTime(lastTrustedAt) : "—"}
            {freshness.ageSeconds !== null ? `，已 ${formatNowDuration(freshness.ageSeconds)} 未更新` : ""}。
            本地秒数已冻结并保留上次快照；点击「刷新」可恢复。
          </span>
        </div>
      ) : snapshot && (consecutiveFailures > 0 || refreshError) ? (
        <div className="nowBanner warning" role="status">
          <strong>轮询失败{consecutiveFailures > 0 ? `（连续 ${consecutiveFailures} 次）` : ""}</strong>
          <span>
            已保留上次状态并暂停本地秒数；最后可信 {lastTrustedAt ? formatClockTime(lastTrustedAt) : "—"}。点击「刷新」重试。
          </span>
        </div>
      ) : null}

      {monitorDegraded ? <MonitorDegradedBanner health={snapshot?.health} /> : null}

      <div className="nowPanelScroll">
        {loading && !snapshot ? (
          <div className="nowStateBox">正在读取实时任务…</div>
        ) : error && !snapshot ? (
          <div className="nowStateBox error">
            <strong>{error}</strong>
            <span>每 5 秒会自动重试，也可以点击右上角「刷新」。</span>
          </div>
        ) : (
          <>
            {pendingCards.length > 0 ? (
              <section className="nowSection" aria-label="待 Muse 裁定阶段">
                <div className="nowSectionHead">
                  <strong>待 Muse 裁定（{pendingCards.length} 张）</strong>
                  <span className="nowSectionHint">责任人：Muse（大脑）· 签收≠放行 · 未裁定前该阶段不得续派</span>
                </div>
                <div className="nowRowList">
                  {pendingCards.map((card) => (
                    <NowPendingCardView card={card} key={card.cardId || card.stage} />
                  ))}
                </div>
              </section>
            ) : null}

            <section className="nowSection" aria-label="当前任务">
              <div className="nowSectionHead">
                <strong>当前任务（{running.length}）</strong>
                <span className="nowSectionHint">卡住置顶 · 跨工作区 · 同一份快照</span>
              </div>
              {running.length === 0 ? (
                <div className="nowEmptyCard" role="status">
                  <strong>现在没有在跑的任务</strong>
                  <span>
                    执行 0 · 排队 0 · 取消中 0。
                    {recentAbnormal.length === 0 && unknown.length === 0
                      ? "近 1 小时也无异常记录，看板每 5 秒自动刷新。"
                      : "下方单列重启待核与近 1 小时异常。"}
                  </span>
                </div>
              ) : (
                <div className="nowRowList">
                  {sortedRunning.map((row) => (
                    <NowRunningRowCard
                      key={`${row.workspaceId}:${row.conversationId}:${row.runId}`}
                      row={row}
                      receivedAtMs={receivedAtMs}
                      nowMs={nowMs}
                      live={freshness.live}
                      stuckThresholdText={stuckThresholdText}
                      lookup={lookup}
                      onOpenConversation={props.onOpenConversation}
                    />
                  ))}
                </div>
              )}
            </section>

            {snapshot?.recentApprovals?.length ? (
              <section className="nowSection" aria-label="最近审批记录">
                <div className="nowSectionHead">
                  <strong>最近审批记录</strong>
                  <span className="nowSectionHint">本次服务启动后最近 {snapshot.recentApprovals.length} 项</span>
                </div>
                {snapshot.recentApprovals.map(item => (
                  <div className="nowCardHead" key={item.eventId}>
                    <span className="nowSectionHint">{formatClockTime(item.occurredAt)}</span>
                    <strong className="nowSeatName" data-seat={lookup.tones?.[item.workspaceId]?.[item.agentId]}>
                      {resolveSeatLabel(item, lookup)}
                    </strong>
                    <span>{item.kind === "permission.approved_by_policy" ? "策略自动批准 · " + item.summary
                      : item.kind === "permission.escalated_muse" ? "审批升级至 Muse" : "审批升级至小志"}</span>
                    <span className="nowSectionHint">等待 {item.waitMs < 1000 ? item.waitMs + " ms" : formatNowDuration(item.waitMs / 1000)}</span>
                  </div>
                ))}
              </section>
            ) : null}

            {unknown.length > 0 ? (
              <section className="nowSection" aria-label="重启待核">
                <div className="nowSectionHead">
                  <strong>重启待核（{unknown.length}）</strong>
                  <span className="nowSectionHint">重启前未终态 · 不是失败或完成 · 不自动重发</span>
                </div>
                <div className="nowRowList">
                  {unknown.map((row) => (
                    <NowUnknownRowCard
                      key={`${row.workspaceId}:${row.conversationId}:${row.runId}`}
                      row={row}
                      lookup={lookup}
                      onOpenConversation={props.onOpenConversation}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {recentAbnormal.length > 0 ? (
              <section className="nowSection" aria-label="近 1 小时异常">
                <div className="nowSectionHead">
                  <strong>近 1 小时异常（{recentAbnormal.length}）</strong>
                  <span className="nowSectionHint">失败与取消另列 · 不提供自动重派</span>
                </div>
                <div className="nowRowList">
                  {recentAbnormal.map((row) => (
                    <NowAbnormalRowCard
                      key={`${row.workspaceId}:${row.conversationId}:${row.runId}`}
                      row={row}
                      lookup={lookup}
                      onOpenConversation={props.onOpenConversation}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            <NowHealthAndGlossary health={snapshot?.health} />
          </>
        )}
      </div>
    </div>
  );
}

function NowPendingCardView({ card }: { card: NowPendingCard }) {
  const cardId = card.cardId || card.stage;
  const reasons = card.pending?.reasons ?? [];
  const reasonTexts = reasons.length > 0 ? reasons.map((reason) => reason.detail) : (card.reasons ?? []);
  const rounds = card.budget?.rounds ?? card.rounds;
  const probes = card.budget?.probes ?? card.probes;
  const requiredItems = card.requiredItems ?? [];
  const outOfScope = card.outOfScope ?? [];
  const roundHistory = card.roundHistory ?? [];
  const findings = card.findings ?? [];
  const recheckScope = card.recheckScope ?? [];
  const lastRound = roundHistory.at(-1);
  const acknowledgedAt = card.acknowledgedAt ?? card.pending?.acknowledgedAt ?? null;
  const triggeredAt = card.triggeredAt ?? card.pending?.triggeredAt ?? null;
  const acknowledgedBy = card.acknowledgedBy ?? card.pending?.acknowledgedBy ?? null;

  return (
    <details className="nowPendingCard" role="group">
      <summary className="nowPendingSummary">
        <span className="nowPendingHead">
          <strong>{card.stage}</strong>
          <span className="nowPendingBadge">{acknowledgedAt ? "已签收·待裁定" : "待裁定"}</span>
        </span>
        {reasonTexts.length > 0 ? (
          <span className="nowPendingReasons">
            {reasonTexts.map((reason, index) => (
              <span className="nowPendingReason" key={index}>{reason}</span>
            ))}
          </span>
        ) : null}
        <span className="nowPendingMeta">
          <span>轮次 {formatBudgetPair(rounds)}</span>
          <span>探针 {formatBudgetPair(probes)}</span>
          {triggeredAt ? <span>待决于 {formatClockTime(triggeredAt)}</span> : null}
          {acknowledgedAt ? <span>签收于 {formatClockTime(acknowledgedAt)}</span> : null}
        </span>
      </summary>

      <div className="nowPendingDetails">
        <dl className="nowPendingDetailGrid">
          <div><dt>卡 ID</dt><dd>{cardId}</dd></div>
          <div><dt>阶段</dt><dd>{card.stage}</dd></div>
          <div><dt>状态</dt><dd>{card.status}</dd></div>
          <div><dt>验收线修订</dt><dd>{card.acceptanceRevision ?? "未上报"}</dd></div>
          <div><dt>基线</dt><dd>{card.baseline ?? "未上报"}</dd></div>
          <div><dt>能否续派</dt><dd>{card.canContinue === null || card.canContinue === undefined ? "未上报" : card.canContinue ? "可以（按裁定范围）" : "不可以"}</dd></div>
          <div><dt>是否已签收</dt><dd>{acknowledgedAt ? `是${acknowledgedBy ? `（${acknowledgedBy}）` : ""}` : "否"}</dd></div>
          <div><dt>预算</dt><dd>轮次 {formatBudgetPair(rounds)} · 探针 {formatBudgetPair(probes)}</dd></div>
        </dl>

        {card.blockedReason ? (
          <div className="nowPendingBlocked">
            <strong>阻止续派：</strong>
            <span>{card.blockedReason.code ?? "未上报"} {card.blockedReason.message ?? ""}</span>
          </div>
        ) : null}

        <div className="nowPendingBlock">
          <strong>必过项（全部 {requiredItems.length} 项，服务端原始字段）</strong>
          {requiredItems.length === 0 ? <span className="nowMuted">未上报</span> : (
            <ul className="nowPendingList">
              {requiredItems.map((item, index) => (
                <li key={`${item.id}:${index}`}>
                  <code>{item.id}</code> {item.statement}
                  {item.evidence ? <span className="nowPendingEvidence">证据：{item.evidence}</span> : null}
                </li>
              ))}
            </ul>
          )}
          {lastRound ? (
            <div className="nowPendingRoundNote">
              最近一轮（第 {lastRound.round ?? "?"} 轮）：
              本轮标为关闭 {lastRound.closed.length ? lastRound.closed.join("、") : "无"} ·
              仍失败 {lastRound.stillFailing.length ? lastRound.stillFailing.join("、") : "无"}
              {lastRound.closed.length + lastRound.stillFailing.length === 0 ? " · 未报告" : ""}
              {lastRound.candidate ? ` · 候选 ${lastRound.candidate}` : ""}
            </div>
          ) : null}
        </div>

        <div className="nowPendingBlock">
          <strong>触发原因（{reasons.length || reasonTexts.length}）</strong>
          {reasons.length > 0 ? (
            <ul className="nowPendingList">
              {reasons.map((reason, index) => (
                <li key={index}>{reason.code ? <code>{reason.code}</code> : null} {reason.detail}</li>
              ))}
            </ul>
          ) : reasonTexts.length > 0 ? (
            <ul className="nowPendingList">
              {reasonTexts.map((reason, index) => <li key={index}>{reason}</li>)}
            </ul>
          ) : <span className="nowMuted">未上报</span>}
        </div>

        <div className="nowPendingBlock">
          <strong>发现 / 登记项（{findings.length}）</strong>
          {findings.length === 0 ? <span className="nowMuted">无登记或未上报</span> : (
            <ul className="nowPendingList">
              {findings.map((finding, index) => (
                <li key={`${finding.id}:${index}`}>
                  <code>{finding.id || "未命名"}</code>
                  {finding.suggestedLevel ? ` [${finding.suggestedLevel}]` : ""}
                  {finding.status ? ` ${finding.status}` : ""}
                  {finding.acceptanceItemId ? ` → 必过项 ${finding.acceptanceItemId}` : ""}
                  {finding.impact ? `：${finding.impact}` : ""}
                  {finding.evidence ? <span className="nowPendingEvidence">证据：{finding.evidence}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="nowPendingBlock">
          <strong>轮次历史（{roundHistory.length}）</strong>
          {roundHistory.length === 0 ? <span className="nowMuted">无历史或未上报</span> : (
            <ul className="nowPendingList">
              {roundHistory.map((record, index) => (
                <li key={index}>
                  第 {record.round ?? "?"} 轮 · 候选 {record.candidate ?? "未上报"} ·
                  关闭 {record.closed.length ? record.closed.join("、") : "无"} ·
                  仍失败 {record.stillFailing.length ? record.stillFailing.join("、") : "无"}
                  {record.recordedAt ? ` · ${formatClockTime(record.recordedAt)}` : ""}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="nowPendingBlock">
          <strong>明确不做（{outOfScope.length}）</strong>
          {outOfScope.length === 0 ? <span className="nowMuted">未上报</span> : (
            <ul className="nowPendingList">
              {outOfScope.map((item, index) => <li key={index}>{item}</li>)}
            </ul>
          )}
        </div>

        <div className="nowPendingBlock">
          <strong>裁定限定复验项（{recheckScope.length}）</strong>
          <span>{recheckScope.length ? recheckScope.join("、") : "未限定 / 未上报"}</span>
        </div>

        <div className="nowPendingOrigin">
          来源：服务端卡当前未携带工作区/会话关联；不按同名阶段猜测归属。本面板只读，不签收、不裁定。
        </div>
      </div>
    </details>
  );
}

function NowRunningRowCard(props: {
  row: NowRow;
  receivedAtMs: number;
  nowMs: number;
  live: boolean;
  stuckThresholdText: string;
  lookup: NowContextLookup;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
}) {
  const { row, receivedAtMs, nowMs, live, stuckThresholdText, lookup } = props;
  const seatLabel = resolveSeatLabel(row, lookup);
  const workspaceLabel = resolveWorkspaceLabel(row, lookup);
  const summary = resolveTaskSummary(row, lookup);
  const phaseBadge = resolvePhaseBadge(row);
  const approvalCount = row.pendingApprovals?.length ?? 0;
  const inputCount = row.pendingInputs?.length ?? 0;
  // A pending tool stays open while the user decides or cancellation settles.
  const executingTool = row.toolRunning && phaseBadge.tone === "tool";
  const liveElapsed = computeLiveSeconds(row.elapsedSeconds, receivedAtMs, nowMs, live);
  const liveIdle = computeLiveSeconds(row.idleSeconds, receivedAtMs, nowMs, live);
  const canNavigate = Boolean(row.workspaceId && row.conversationId);
  const isQueued = row.lifecycle === "queued";

  return (
    <article className={`nowCard${row.stuck ? " stuck" : ""}${executingTool ? " toolRunning" : ""}${isQueued ? " queued" : ""}`}>
      <div className="nowCardHead">
        <span
          className={`nowStatusDot${row.stuck ? " stuck" : executingTool ? " tool" : ` tone-${phaseBadge.tone}`}`}
          aria-hidden="true"
        />
        <strong className="nowSeatName" title={seatLabel}>{seatLabel}</strong>
        <span className="nowWorkspaceTag" title={`工作区：${workspaceLabel}`}>{workspaceLabel}</span>
        <div className="nowBadgeGroup">
          {row.stuck ? (
            <span
              className="nowStuckBadge"
              title={`已超过 ${stuckThresholdText} 无真实进展（含等待审批）`}
            >
              卡住
            </span>
          ) : null}
          {approvalCount > 0 ? (
            <span className="nowWaitBadge" title={`未解决审批请求：${(row.pendingApprovals ?? []).join("、")}`}>
              等你审批 ×{approvalCount}
            </span>
          ) : null}
          {inputCount > 0 ? (
            <span className="nowWaitBadge" title={`未解决输入请求：${(row.pendingInputs ?? []).join("、")}`}>
              等你输入 ×{inputCount}
            </span>
          ) : null}
          {row.longTool ? (
            <span className="nowLongToolBadge" title="工具运行超过 10 分钟；只提醒，不自动取消">
              长工具 {formatNowDuration(row.toolSeconds ?? null)}
            </span>
          ) : null}
          {executingTool ? (
            <span className="nowToolBadge active" title="当前有工具正在执行，长工具不计为卡住">
              工具进行中
            </span>
          ) : (
            <span className={`nowPhaseBadge tone-${phaseBadge.tone}`}>
              {phaseBadge.label}
            </span>
          )}
        </div>
      </div>

      <div className="nowSummary" title={summary}>{summary}</div>

      {isQueued ? (
        <div className="nowQueueInfo">
          <span>排队第 {row.queuePosition ?? "未知"} 位</span>
          <span>已排 {formatNowDuration(row.queuedSeconds ?? null)}</span>
          <span title="queuedAt 为消息创建时间（近似入队时刻）">
            入队≈{row.queuedAt ? formatClockTime(row.queuedAt) : "未上报"}
          </span>
        </div>
      ) : null}

      {row.lifecycle === "cancelling" ? (
        <div className="nowCancelInfo">取消中：已请求停止，等待底层结算；结算前仍占席位。</div>
      ) : null}

      <dl className="nowMetrics">
        <div className="nowMetricItem">
          <dt>模型</dt>
          <dd className="nowMetricMono" title={row.model ?? "尚未上报模型"}>{row.model ?? "未知"}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>已跑时长</dt>
          <dd className="nowMetricNum">{isQueued ? "未开工" : formatNowDuration(liveElapsed)}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>距最后活动</dt>
          <dd className={`nowMetricNum${row.stuck ? " stuck" : ""}`}>
            {isQueued ? "—" : formatIdleDuration(liveIdle)}
          </dd>
        </div>
        <div className="nowMetricItem">
          <dt>工具状态</dt>
          <dd className={executingTool ? "nowMetricToolActive" : "nowMetricMuted"}>
            {executingTool
              ? `进行中${row.toolSeconds !== undefined ? `（${formatNowDuration(row.toolSeconds)}）` : ""}`
              : row.toolRunning ? phaseBadge.label : "空闲"}
          </dd>
        </div>
      </dl>

      {canNavigate ? (
        <div className="nowCardFoot">
          <button
            type="button"
            className="nowLocateBtn"
            onClick={() => props.onOpenConversation(row.workspaceId, row.conversationId)}
          >
            定位会话
          </button>
        </div>
      ) : null}
    </article>
  );
}

function NowUnknownRowCard(props: {
  row: NowRow;
  lookup: NowContextLookup;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
}) {
  const { row, lookup } = props;
  const seatLabel = resolveSeatLabel(row, lookup);
  const workspaceLabel = resolveWorkspaceLabel(row, lookup);
  const summary = resolveTaskSummary(row, lookup);
  const canNavigate = Boolean(row.workspaceId && row.conversationId);
  return (
    <article className="nowCard abnormal tone-muted unknownCard">
      <div className="nowCardHead">
        <span className="nowStatusDot abnormal-muted" aria-hidden="true" />
        <strong className="nowSeatName" title={seatLabel}>{seatLabel}</strong>
        <span className="nowWorkspaceTag" title={`工作区：${workspaceLabel}`}>{workspaceLabel}</span>
        <div className="nowBadgeGroup">
          <span className="nowOutcomeBadge tone-muted">重启待核</span>
        </div>
      </div>
      <div className="nowSummary" title={summary}>{summary}</div>
      <div className="nowReason unknownNote">
        重启前未到终态，单列为 unknown；不是失败也不是完成。原因码：{row.reasonCode ?? "未记录（不推断）"}。
      </div>
      <dl className="nowMetrics">
        <div className="nowMetricItem">
          <dt>模型</dt>
          <dd className="nowMetricMono" title={row.model ?? "尚未上报模型"}>{row.model ?? "未知"}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>最后已知状态</dt>
          <dd className="nowMetricMuted">{row.phase}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>已跑时长</dt>
          <dd className="nowMetricMuted">未记录</dd>
        </div>
        <div className="nowMetricItem">
          <dt>发现于</dt>
          <dd className="nowMetricNum">{row.unknownSince ? formatClockTime(row.unknownSince) : "—"}</dd>
        </div>
      </dl>
      {canNavigate ? (
        <div className="nowCardFoot">
          <button
            type="button"
            className="nowLocateBtn"
            onClick={() => props.onOpenConversation(row.workspaceId, row.conversationId)}
          >
            查看会话
          </button>
        </div>
      ) : null}
    </article>
  );
}

function NowAbnormalRowCard(props: {
  row: NowRow;
  lookup: NowContextLookup;
  onOpenConversation: (workspaceId: string, conversationId: string) => void;
}) {
  const { row, lookup } = props;
  const seatLabel = resolveSeatLabel(row, lookup);
  const workspaceLabel = resolveWorkspaceLabel(row, lookup);
  const summary = resolveTaskSummary(row, lookup);
  const outcomeBadge = resolveOutcomeBadge(row.outcome, row.reasonCode);
  const sendFacts = describeSendFacts(row);
  const canNavigate = Boolean(row.workspaceId && row.conversationId);
  const isFailure = row.outcome === "failed" || row.outcome === "send_unknown";

  return (
    <article className={`nowCard abnormal tone-${outcomeBadge.tone}`}>
      <div className="nowCardHead">
        <span className={`nowStatusDot abnormal-${outcomeBadge.tone}`} aria-hidden="true" />
        <strong className="nowSeatName" title={seatLabel}>{seatLabel}</strong>
        <span className="nowWorkspaceTag" title={`工作区：${workspaceLabel}`}>{workspaceLabel}</span>
        <div className="nowBadgeGroup">
          <span className={`nowOutcomeBadge tone-${outcomeBadge.tone}`}>{outcomeBadge.label}</span>
          {sendFacts.map((fact) => (
            <span className="nowFactBadge" key={fact}>{fact}</span>
          ))}
        </div>
      </div>

      <div className="nowSummary" title={summary}>{summary}</div>
      {row.reason ? <div className="nowReason" title={row.reason}>{row.reason}</div> : null}
      {isFailure ? (
        <div className="nowBoundaryNote">{describeFailureBoundary(row)}</div>
      ) : null}

      <dl className="nowMetrics">
        <div className="nowMetricItem">
          <dt>模型</dt>
          <dd className="nowMetricMono" title={row.model ?? "尚未上报模型"}>{row.model ?? "未知"}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>已跑时长</dt>
          <dd className="nowMetricNum">{formatNowDuration(row.elapsedSeconds)}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>距最后活动</dt>
          <dd className="nowMetricNum">{formatIdleDuration(row.idleSeconds)}</dd>
        </div>
        <div className="nowMetricItem">
          <dt>工具状态</dt>
          <dd className="nowMetricMuted">{row.toolRunning ? "进行中" : "已结束"}</dd>
        </div>
      </dl>

      {canNavigate ? (
        <div className="nowCardFoot">
          <button
            type="button"
            className="nowLocateBtn"
            onClick={() => props.onOpenConversation(row.workspaceId, row.conversationId)}
          >
            查看会话
          </button>
        </div>
      ) : null}
    </article>
  );
}

function isMonitorDegraded(health: NowHealth | undefined): boolean {
  if (!health) return false;
  return health.monitor.degraded
    || health.events.blocked
    || (health.events.pending ?? 0) > 0
    || (health.events.overflow ?? 0) > 0
    || (health.log.enabled && health.log.writable === false);
}

function MonitorDegradedBanner({ health }: { health?: NowHealth }) {
  if (!health) return null;
  const reasons: string[] = [];
  if (health.monitor.degraded) {
    reasons.push(`后台采样降级中${health.monitor.lastSuccessAt ? `（最近成功 ${formatClockTime(health.monitor.lastSuccessAt)}）` : "（尚无成功采样）"}；卡住/恢复事件可能延迟或缺失`);
  }
  if (health.events.blocked) reasons.push("事件账本阻塞（blocked 不是持久保护，重启或外部重写文件后可解除）");
  if ((health.events.pending ?? 0) > 0) reasons.push(`事件账本待写 ${health.events.pending} 条`);
  if ((health.events.overflow ?? 0) > 0) reasons.push(`事件账本溢出丢弃 ${health.events.overflow} 条`);
  if (health.log.enabled && health.log.writable === false) reasons.push("服务日志不可写");
  return (
    <div className="nowBanner degraded" role="alert">
      <strong>监控降级</strong>
      <ul className="nowHealthReasonList">
        {reasons.map((reason) => <li key={reason}>{reason}</li>)}
      </ul>
      <span>
        监控失败尝试 {health.monitor.failures ?? "未上报"} 次
        {health.log.enabled ? ` · 日志失败尝试 ${health.log.failures ?? "未上报"} 次` : ""}
        （降级期间每 5 秒 tick 计入，是失败尝试次数，不是故障次数）
      </span>
    </div>
  );
}

function NowHealthAndGlossary({ health }: { health?: NowHealth }) {
  const degraded = isMonitorDegraded(health);
  return (
    <section className="nowGlossary" aria-label="口径与后台健康">
      <div className={`nowHealthLine${degraded ? " degraded" : ""}`}>
        <strong>后台监控：{!health ? "未上报" : degraded ? "降级" : "正常"}</strong>
        {health ? (
          <span>
            最近成功采样 {health.monitor.lastSuccessAt ? formatClockTime(health.monitor.lastSuccessAt) : "—"}
            {" · "}监控失败尝试 {health.monitor.failures ?? "未上报"} 次
            {" · "}账本待写 {health.events.pending ?? "未上报"} / 阻塞 {health.events.blocked ? "是" : "否"}
            {" · "}日志 {health.log.enabled ? (health.log.writable === false ? "不可写" : "可写") : "未启用"}
          </span>
        ) : null}
      </div>
      <details className="nowGlossaryDetails">
        <summary>口径说明（queuedAt / promptCalls / failures / failed / unknown）</summary>
        <ul>
          <li><strong>queuedAt</strong>：消息创建时间，近似入队时刻（不是精确入队瞬间）；重启后由消息创建时间还原。排队时长止于开工/终态/unknown。</li>
          <li><strong>promptCalls</strong>：本地对运行时 prompt 的调用计数。0 表示可核实未调用本地 prompt，不承诺对方未收到任何字节；1 表示已进入 prompt 调用，可能已产生外部效果。</li>
          <li><strong>failed</strong>：兼容外壳，表示运行以失败落定，不等于“任务肯定未执行”。需结合 reasonCode（send_unknown / before_send）与 promptCalls 核对；系统不提供自动重派。</li>
          <li><strong>failures</strong>：monitor.failures / log.failures 是失败尝试次数（降级期间每个 5 秒 tick 计入），不是故障次数。blocked 仅在当前进程/文件未被外部重写期间阻止追加，不是持久保护。</li>
          <li><strong>unknown</strong>：重启前未终态的观察记录，单列，不是失败或完成，不继续累加运行秒数，也不自动重发。</li>
          <li><strong>分责</strong>：审批/输入按未解决请求集合计数（“等你”）；阶段裁定按待决卡计数（“待 Muse/大脑”）。等待可与执行重叠，不合计为任务数。</li>
        </ul>
      </details>
    </section>
  );
}

type FetchRecord = { controller: AbortController; reason: "timeout" | "manual" | "unmount" | "superseded" | null };

function NowPanelView(props: NowPanelProps) {
  const [snapshot, setSnapshot] = useState<NowSnapshot | null>(null);
  const [receivedAtMs, setReceivedAtMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);
  const [offline, setOffline] = useState(() =>
    typeof navigator !== "undefined" && typeof navigator.onLine === "boolean" ? !navigator.onLine : false);
  const [extraMeta, setExtraMeta] = useState<CachedMetadata>({
    workspacesById: {},
    conversationsByWorkspace: {},
    agentsByWorkspace: {},
  });

  const snapshotRef = useRef<NowSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const generationRef = useRef(new NowFetchGeneration());
  const controllerRef = useRef<FetchRecord | null>(null);
  const pollerRef = useRef<NowPoller | null>(null);
  const mountedRef = useRef(true);
  const metaControllersRef = useRef<Set<AbortController>>(new Set());
  const attemptedMetaRef = useRef({
    workspaceIds: new Set<string>(),
    agentKeys: new Set<string>(),
    conversationKeys: new Set<string>(),
  });

  const fetchSnapshot = useCallback(async () => {
    const prior = controllerRef.current;
    if (prior) {
      prior.reason = "superseded";
      prior.controller.abort();
    }
    const controller = new AbortController();
    const record: FetchRecord = { controller, reason: null };
    controllerRef.current = record;
    const generation = generationRef.current.next();
    const token = pollerRef.current?.onFetchStarted() ?? 0;
    setRefreshing(true);
    const timeoutId = window.setTimeout(() => {
      if (controllerRef.current === record) {
        record.reason = "timeout";
        controller.abort();
      }
    }, NOW_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch("/api/brain/now", { signal: controller.signal });
      if (!response.ok) throw new Error(`实时看板请求失败（${response.status}）`);
      const parsed = normalizeNowSnapshot(await response.json());
      if (!parsed) throw new Error("实时看板返回格式异常");
      if (record.reason || !generationRef.current.isCurrent(generation)) return;
      const now = Date.now();
      setSnapshot(parsed);
      setReceivedAtMs(now);
      setNowMs(now);
      setError(null);
      setRefreshError(null);
      setConsecutiveFailures(0);
    } catch (fetchError: unknown) {
      if (record.reason === "manual" || record.reason === "unmount" || record.reason === "superseded") return;
      if ((fetchError as { name?: string }).name === "AbortError" && record.reason !== "timeout") return;
      if (!generationRef.current.isCurrent(generation)) return;
      setConsecutiveFailures((count) => count + 1);
      if (!snapshotRef.current) setError(record.reason === "timeout" ? "现在看板请求超时" : "现在看板暂时无法加载");
      else setRefreshError(record.reason === "timeout" ? "实时看板请求超时" : "实时看板请求失败");
    } finally {
      window.clearTimeout(timeoutId);
      if (controllerRef.current === record) controllerRef.current = null;
      pollerRef.current?.onFetchSettled(token);
      if (generationRef.current.isCurrent(generation)) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  // 独立 5 秒轮询，不依赖聊天消息或会话切换。
  useEffect(() => {
    mountedRef.current = true;
    const poller = new NowPoller(() => {
      void fetchSnapshot();
    }, NOW_POLL_INTERVAL_MS);
    pollerRef.current = poller;
    poller.start();
    return () => {
      mountedRef.current = false;
      poller.dispose();
      pollerRef.current = null;
      const current = controllerRef.current;
      if (current) {
        current.reason = "unmount";
        current.controller.abort();
        controllerRef.current = null;
      }
      for (const controller of metaControllersRef.current) controller.abort();
      metaControllersRef.current.clear();
    };
  }, [fetchSnapshot]);

  // 每秒推进本地时钟：用于刷新过期状态；只有新鲜且无失败时才允许本地秒数递增。
  useEffect(() => {
    if (!snapshot) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [snapshot !== null]);

  // 断网/恢复：断网时冻结秒数并标识；恢复网络立刻中止挂起请求并重试。
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOffline = () => setOffline(true);
    const handleOnline = () => {
      setOffline(false);
      const current = controllerRef.current;
      if (current) {
        current.reason = "manual";
        current.controller.abort();
      }
      pollerRef.current?.refreshNow();
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = formatNowDocumentTitle(snapshot);
    return () => {
      document.title = "Orbit";
    };
  }, [snapshot]);

  const lookup = useMemo<NowContextLookup>(() => {
    const workspacesById: Record<string, string> = { ...extraMeta.workspacesById };
    for (const workspace of props.workspaces) {
      if (workspace.id && workspace.name) workspacesById[workspace.id] = workspace.name;
    }

    const conversationsByWorkspace: Record<string, Record<string, string>> = {};
    for (const [workspaceId, convMap] of Object.entries(extraMeta.conversationsByWorkspace)) {
      conversationsByWorkspace[workspaceId] = { ...convMap };
    }
    for (const [workspaceId, conversations] of Object.entries(props.conversationsByWorkspace)) {
      const target = conversationsByWorkspace[workspaceId] ?? {};
      for (const conversation of conversations) {
        if (conversation.id && conversation.name) target[conversation.id] = conversation.name;
      }
      conversationsByWorkspace[workspaceId] = target;
    }

    const agentsByWorkspace: Record<string, Record<string, string>> = {};
    for (const [workspaceId, agentMap] of Object.entries(extraMeta.agentsByWorkspace)) {
      agentsByWorkspace[workspaceId] = { ...agentMap };
    }
    if (props.currentWorkspaceId) {
      const currentMap = agentsByWorkspace[props.currentWorkspaceId] ?? {};
      for (const agent of props.currentWorkspaceAgents) {
        if (agent.id && agent.label) currentMap[agent.id] = agent.label;
      }
      agentsByWorkspace[props.currentWorkspaceId] = currentMap;
    }

    return {
      workspacesById,
      conversationsByWorkspace,
      agentsByWorkspace,
      taskSummaryByRunId: { ...props.currentTaskSummaries },
    };
  }, [
    extraMeta,
    props.workspaces,
    props.conversationsByWorkspace,
    props.currentWorkspaceId,
    props.currentWorkspaceAgents,
    props.currentTaskSummaries,
  ]);

  // 跨工作区或新派活会话出现未知 ID 时按工作区补拉名称。
  // 失败时释放 attempted，让下个快照轮询重试；晚到成功响应不被丢弃。
  useEffect(() => {
    if (!snapshot) return;
    const allRows = [...snapshot.running, ...(snapshot.unknown ?? []), ...snapshot.recentAbnormal];
    if (allRows.length === 0) return;
    const missing = findMissingLookupTargets(allRows, lookup, attemptedMetaRef.current);
    if (
      missing.missingWorkspaceIds.length === 0
      && missing.agentWorkspaceIds.length === 0
      && missing.conversationWorkspaceIds.length === 0
    ) {
      return;
    }
    const startFetch = (url: string): AbortController => {
      const controller = new AbortController();
      metaControllersRef.current.add(controller);
      return controller;
    };
    const finishFetch = (controller: AbortController) => {
      metaControllersRef.current.delete(controller);
    };
    const fetchJsonArray = async <T,>(url: string, controller: AbortController): Promise<T[]> => {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error("metadata request failed");
      const body = await response.json();
      if (!Array.isArray(body)) throw new Error("metadata response invalid");
      return body as T[];
    };

    if (missing.missingWorkspaceIds.length > 0) {
      const ids = missing.missingWorkspaceIds;
      for (const id of ids) attemptedMetaRef.current.workspaceIds.add(id);
      const controller = startFetch("/api/workspaces");
      void fetchJsonArray<Workspace>("/api/workspaces", controller)
        .then((list) => {
          if (!mountedRef.current) return;
          setExtraMeta((previous) => {
            const nextWorkspaces = { ...previous.workspacesById };
            for (const workspace of list) {
              if (workspace?.id && workspace?.name) nextWorkspaces[workspace.id] = workspace.name;
            }
            return { ...previous, workspacesById: nextWorkspaces };
          });
        })
        .catch(() => {
          for (const id of ids) attemptedMetaRef.current.workspaceIds.delete(id);
        })
        .finally(() => finishFetch(controller));
    }

    for (const agentKey of missing.agentKeys) {
      attemptedMetaRef.current.agentKeys.add(agentKey);
    }
    for (const workspaceId of missing.agentWorkspaceIds) {
      const keys = missing.agentKeys.filter((key) => key.startsWith(`${workspaceId}:`));
      const url = `/api/agents?workspaceId=${encodeURIComponent(workspaceId)}`;
      const controller = startFetch(url);
      void fetchJsonArray<AgentConfig>(url, controller)
        .then((list) => {
          if (!mountedRef.current) return;
          setExtraMeta((previous) => {
            const nextMap = { ...(previous.agentsByWorkspace[workspaceId] ?? {}) };
            for (const agent of list) {
              if (agent?.id && agent?.name) nextMap[agent.id] = agent.name;
            }
            return {
              ...previous,
              agentsByWorkspace: { ...previous.agentsByWorkspace, [workspaceId]: nextMap },
            };
          });
        })
        .catch(() => {
          for (const key of keys) attemptedMetaRef.current.agentKeys.delete(key);
        })
        .finally(() => finishFetch(controller));
    }

    for (const convKey of missing.conversationKeys) {
      attemptedMetaRef.current.conversationKeys.add(convKey);
    }
    for (const workspaceId of missing.conversationWorkspaceIds) {
      const keys = missing.conversationKeys.filter((key) => key.startsWith(`${workspaceId}:`));
      const url = `/api/workspaces/${encodeURIComponent(workspaceId)}/conversations`;
      const controller = startFetch(url);
      void fetchJsonArray<Conversation>(url, controller)
        .then((list) => {
          if (!mountedRef.current) return;
          setExtraMeta((previous) => {
            const nextMap = { ...(previous.conversationsByWorkspace[workspaceId] ?? {}) };
            for (const conversation of list) {
              if (conversation?.id && conversation?.name) nextMap[conversation.id] = conversation.name;
            }
            return {
              ...previous,
              conversationsByWorkspace: { ...previous.conversationsByWorkspace, [workspaceId]: nextMap },
            };
          });
        })
        .catch(() => {
          for (const key of keys) attemptedMetaRef.current.conversationKeys.delete(key);
        })
        .finally(() => finishFetch(controller));
    }
  }, [snapshot, lookup]);

  const handleManualRefresh = useCallback(() => {
    // 挂起请求会先被中止（settle 后 poller 立即补发），避免手动刷新只排进队列。
    const current = controllerRef.current;
    if (current) {
      current.reason = "manual";
      current.controller.abort();
    }
    pollerRef.current?.refreshNow();
  }, []);

  return (
    <NowPanelContent
      snapshot={snapshot}
      receivedAtMs={receivedAtMs ?? 0}
      nowMs={nowMs}
      loading={loading}
      refreshing={refreshing}
      error={error}
      refreshError={refreshError}
      lookup={lookup}
      onManualRefresh={handleManualRefresh}
      onOpenConversation={props.onOpenConversation}
      consecutiveFailures={consecutiveFailures}
      offline={offline}
    />
  );
}

export const NowPanel = memo(NowPanelView);
