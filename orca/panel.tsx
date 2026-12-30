import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Grid,
  Heading,
  Input,
  KeyValue,
  Markdown,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  type PanelContext,
  type TableColumn,
  type TableRow,
  type Tone,
} from 'orca'

type BackendRow = {
  id: string
  vendor: string
  kind: string
  enabled: boolean
  available: boolean
  availabilityReason: string
  healthState: string
  successes: number
  failures: number
  lastFailureClass: string | null
  calls: number
  okCalls: number
}

type LedgerEntry = {
  ts: string
  kind: string
  task: string
  backend: string
  vendor: string
  ok: boolean
  cached: boolean
  secretCount: number
  dlpAction: string
  durationMs: number
}

type CheckpointEntry = {
  id: string
  cwd: string
  ref: string
  kind: string
  task: string
  ts: string
}

type SecurityAlert = {
  id: string
  ts: string
  kind: string
  agent?: string
  tool?: string
  message: string
}

type Snapshot = {
  version: string
  statusLine: string
  config: {
    enabled: boolean
    dlpMode: 'redact' | 'local-only' | 'block'
    priorityMode: boolean
    writeMode: boolean
    allowLocalToCloudFailover: boolean
    reserveGuard: boolean
    reservePercent: number
    sandbox: string
    features: {
      liveQuota: boolean
      localProbe: boolean
      gitSafety: boolean
      repoPolicy: boolean
    }
  }
  workspace: {
    id: string | null
    name: string
    branch: string
    path: string
  } | null
  backends: BackendRow[]
  quota: {
    fetchedAt: number | null
    local?: { ok?: boolean; baseUrl?: string; models?: string[] } | null
  } | null
  ledger: {
    totalCalls: number
    okCalls: number
    dlpRedactions: number
    dlpBlocks: number
    crossReviews: number
    cacheHits: number
    totalInputTokens: number
    totalOutputTokens: number
    estimatedCostUsd: number
    estimatedSavedCalls: number
    recent: LedgerEntry[]
  }
  checkpoints: CheckpointEntry[]
  alerts: SecurityAlert[]
  repoPolicy: {
    exists: boolean
    denyPaths: string[]
    localOnlyPaths: string[]
    denyCommands: string[]
  }
  repoHooks: {
    hasHooks: boolean
    trusted: boolean
    changed: boolean
    files: string[]
  }
}

type ReviewResult = {
  ok: boolean
  backend: string
  vendor: string
  output: string
  error: string
  durationMs: number
  secretCount: number
  consensus: boolean
}

const snap = atom<Snapshot | null>(null)
const activeTab = atom('anvil.tab', 'overview', { persist: 'plugin' })
const loading = atom(false)
const refreshing = atom(false)
const loadError = atom('')
const notice = atom('')

const reviewAuthorVendor = atom('anvil.reviewAuthor', 'google', { persist: 'plugin' })
const reviewMode = atom('anvil.reviewMode', 'single', { persist: 'plugin' })
const reviewTier = atom('anvil.reviewTier', 'hard', { persist: 'plugin' })
const reviewFocus = atom('')
const reviewGitRef = atom('')
const reviewing = atom(false)
const reviewResult = atom<ReviewResult | null>(null)
const rewinding = atom(false)

async function loadSnapshot(): Promise<void> {
  set(loading, true)
  try {
    const data = (await plugin.request('anvil.snapshot')) as Snapshot
    set(snap, data)
    set(loadError, '')
  } catch (err) {
    set(loadError, err instanceof Error ? err.message : 'Failed to load Anvil Router status')
  } finally {
    set(loading, false)
  }
}

async function refreshAll(): Promise<void> {
  set(refreshing, true)
  set(notice, '')
  try {
    const data = (await plugin.request('anvil.refresh')) as Snapshot
    set(snap, data)
    set(notice, 'Refreshed backend health, quota, and Local LLM probe.')
  } catch (err) {
    set(loadError, err instanceof Error ? err.message : 'Refresh failed')
  } finally {
    set(refreshing, false)
  }
}

async function updateSetting(key: string, value: string | number | boolean): Promise<void> {
  try {
    const data = (await plugin.request('anvil.updateSetting', { key, value })) as Snapshot
    set(snap, data)
    set(notice, '')
  } catch (err) {
    set(loadError, err instanceof Error ? err.message : `Failed to update ${key}`)
  }
}

async function runCrossReview(): Promise<void> {
  set(reviewing, true)
  set(reviewResult, null)
  set(notice, '')
  try {
    const res = (await plugin.request(
      'anvil.crossReview',
      {
        authorVendor: read(reviewAuthorVendor),
        mode: read(reviewMode),
        tier: read(reviewTier),
        focus: read(reviewFocus),
        gitRef: read(reviewGitRef),
      },
      { timeoutMs: 120_000 },
    )) as ReviewResult
    set(reviewResult, res)
    void loadSnapshot()
  } catch (err) {
    set(reviewResult, {
      ok: false,
      backend: '',
      vendor: '',
      output: '',
      error: err instanceof Error ? err.message : 'Cross-model review timed out or failed',
      durationMs: 0,
      secretCount: 0,
      consensus: false,
    })
  } finally {
    set(reviewing, false)
  }
}

async function rewindTo(checkpointId: string): Promise<void> {
  set(rewinding, true)
  try {
    const res = (await plugin.request('anvil.rewind', { checkpointId })) as { ok: boolean; id?: string; error?: string }
    set(notice, res.ok ? `Rewound workspace to checkpoint ${res.id || 'latest'}.` : `Rewind failed: ${res.error || 'unknown error'}`)
    await loadSnapshot()
  } finally {
    set(rewinding, false)
  }
}

async function trustHooks(): Promise<void> {
  const res = (await plugin.request('anvil.trustHooks')) as { ok: boolean; files?: string[] }
  if (res.ok) {
    set(notice, `Trusted repo hooks (${(res.files || []).join(', ')}).`)
    await loadSnapshot()
  }
}

async function resetHealth(): Promise<void> {
  const data = (await plugin.request('anvil.resetHealth')) as Snapshot
  set(snap, data)
  set(notice, 'Backend circuit-breaker health reset.')
}

async function clearAlerts(): Promise<void> {
  const data = (await plugin.request('anvil.clearAlerts')) as Snapshot
  set(snap, data)
  set(notice, 'Security alerts cleared.')
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('anvil.changed', () => {
      void loadSnapshot()
    }),
  )
  void loadSnapshot()
}

function dlpTone(mode: string): Tone {
  if (mode === 'local-only') return 'accent'
  if (mode === 'block') return 'danger'
  return 'success'
}

function healthTone(state: string, enabled: boolean): Tone {
  if (!enabled) return 'neutral'
  if (state === 'healthy') return 'success'
  if (state === 'probation') return 'warning'
  return 'danger'
}

function KpiCard(p: { title: string; value: string; hint: string; tone?: Tone }) {
  return (
    <Card title={p.title}>
      <Stack gap="xs">
        <Text size="md" weight="semibold" tone={p.tone}>
          {p.value}
        </Text>
        <Text size="xs" muted>
          {p.hint}
        </Text>
      </Stack>
    </Card>
  )
}

function OverviewTab({ s }: { s: Snapshot }) {
  const healthyCount = s.backends.filter((b) => b.enabled && b.healthState !== 'down').length
  const localOnline = Boolean(s.quota?.local?.ok)

  return (
    <Stack gap="md">
      {s.repoHooks.hasHooks && !s.repoHooks.trusted && (
        <Callout
          tone="warning"
          icon="warning"
          title={s.repoHooks.changed ? 'Repository hooks changed since approval' : 'Untrusted repository hooks detected'}
        >
          <Stack gap="xs">
            <Text size="sm">Files: {s.repoHooks.files.join(', ')}</Text>
            <Row gap="xs">
              <Button size="xs" variant="outline" tone="warning" onPress={() => void trustHooks()}>
                Trust hooks
              </Button>
            </Row>
          </Stack>
        </Callout>
      )}

      <Grid columns={2} gap="sm">
        <KpiCard
          title="Backends Ready"
          value={`${healthyCount} / ${s.backends.length}`}
          hint={localOnline ? 'Local LLM online' : 'Cloud-first + Local fallback'}
          tone={healthyCount > 0 ? 'success' : 'warning'}
        />
        <KpiCard
          title="DLP Firewall"
          value={s.config.dlpMode}
          hint={`${s.ledger.dlpRedactions} redacted · ${s.ledger.dlpBlocks} blocked`}
          tone={dlpTone(s.config.dlpMode)}
        />
        <KpiCard
          title="Delegations & Reviews"
          value={`${s.ledger.totalCalls}`}
          hint={`${s.ledger.crossReviews} cross-reviews · ${s.ledger.cacheHits} cache hits`}
          tone="accent"
        />
        <KpiCard
          title="Security Alerts"
          value={`${s.alerts.length}`}
          hint={s.alerts.length > 0 ? 'Check Security tab' : 'No secrets or injections flagged'}
          tone={s.alerts.length > 0 ? 'warning' : 'success'}
        />
      </Grid>

      <Card title="Router Controls" description="Synced with ~/.anvil-router/config.json and the MCP server">
        <Stack gap="sm">
          <Switch
            label="Anvil Router enabled"
            checked={s.config.enabled}
            onChange={(v) => void updateSetting('enabled', v)}
          />
          <Switch
            label="Priority Mode (proactively delegate heavy read/analysis)"
            checked={s.config.priorityMode}
            onChange={(v) => void updateSetting('priorityMode', v)}
          />
          <Switch
            label="Write Mode (allow delegated edits with worktree & checkpoints)"
            checked={s.config.writeMode}
            onChange={(v) => void updateSetting('writeMode', v)}
          />
          <Switch
            label="Enforce .anvil-policy.json guardrails"
            checked={s.config.features.repoPolicy}
            onChange={(v) => void updateSetting('repoPolicy', v)}
          />
          <Switch
            label="Reserve Guard (demote low-quota cloud backends)"
            checked={s.config.reserveGuard}
            onChange={(v) => void updateSetting('reserveGuard', v)}
          />
          <Select
            label="DLP Secret Redaction Mode"
            value={s.config.dlpMode}
            options={[
              { value: 'redact', label: 'Redact secrets before cloud dispatch (Recommended)' },
              { value: 'local-only', label: 'Local-Only — force Local LLM when secrets found' },
              { value: 'block', label: 'Block — refuse dispatch when secrets found' },
            ]}
            onChange={(v) => void updateSetting('dlpMode', v)}
          />
        </Stack>
      </Card>

      <Card title="Active Workspace & MCP">
        <KeyValue
          items={[
            { label: 'Workspace', value: s.workspace ? s.workspace.name || s.workspace.path : 'None focused' },
            { label: 'Branch', value: s.workspace?.branch || '—', code: true },
            { label: 'MCP Server', value: 'anvil-router (stdio, auto-offered to Orca agents)', code: true },
            { label: 'Sandbox', value: s.config.sandbox, code: true },
            { label: 'Repo Policy', value: s.repoPolicy.exists ? 'Active (.anvil-policy.json)' : 'Not configured' },
          ]}
        />
      </Card>
    </Stack>
  )
}

function BackendsTab({ s }: { s: Snapshot }) {
  const columns: TableColumn[] = [
    { key: 'id', label: 'Backend', width: 'sm' },
    { key: 'vendor', label: 'Vendor', width: 'sm' },
    { key: 'health', label: 'Health', width: 'sm' },
    { key: 'calls', label: 'OK / Calls', width: 'sm', align: 'end' },
  ]
  const rows: TableRow[] = s.backends.map((b) => ({
    key: b.id,
    cells: {
      id: b.id,
      vendor: `${b.vendor} (${b.kind})`,
      health: b.enabled ? b.healthState : 'disabled',
      calls: `${b.okCalls}/${b.calls}`,
    },
  }))

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Text size="sm" muted>
          Failover chain runs top-to-bottom. Local LLM stays last and never leaks to cloud.
        </Text>
        <Button size="xs" variant="outline" icon="refresh" onPress={() => void resetHealth()}>
          Reset health
        </Button>
      </Row>

      <Table label="Backend Routing Order" columns={columns} rows={rows} maxHeight="md" />

      <Card title="Enable / Disable Backends">
        <Stack gap="xs">
          {s.backends.map((b) => (
            <Row key={b.id} justify="between" align="center" gap="sm">
              <Row gap="xs" align="center">
                <Switch
                  label={`${b.id} (${b.vendor})`}
                  checked={b.enabled}
                  onChange={(v) => void updateSetting(`backend:${b.id}`, v)}
                />
              </Row>
              <Badge tone={healthTone(b.healthState, b.enabled)}>
                {b.enabled ? b.healthState : 'off'}
              </Badge>
            </Row>
          ))}
        </Stack>
      </Card>
    </Stack>
  )
}

function ReviewTab({ s }: { s: Snapshot }) {
  const result = read(reviewResult)
  const isReviewing = read(reviewing)
  const isRewinding = read(rewinding)

  return (
    <Stack gap="md">
      <Card
        title="Cross-Model Code Review"
        description="Collects git diff from the focused workspace, redacts secrets, and reviews with a DIFFERENT vendor."
      >
        <Stack gap="sm">
          <Grid columns={2} gap="sm">
            <Select
              label="Author Vendor (excluded)"
              value={read(reviewAuthorVendor)}
              options={[
                { value: 'google', label: 'Google (Gemini / Antigravity)' },
                { value: 'openai', label: 'OpenAI (Codex / GPT)' },
                { value: 'anthropic', label: 'Anthropic (Claude)' },
                { value: 'local', label: 'Local LLM' },
              ]}
              onChange={(v) => set(reviewAuthorVendor, v)}
            />
            <Select
              label="Review Mode"
              value={read(reviewMode)}
              options={[
                { value: 'single', label: 'Single non-author reviewer' },
                { value: 'consensus', label: 'Consensus (2 reviewers + arbiter)' },
              ]}
              onChange={(v) => set(reviewMode, v)}
            />
          </Grid>

          <Grid columns={2} gap="sm">
            <Select
              label="Difficulty Tier"
              value={read(reviewTier)}
              options={[
                { value: 'hard', label: 'Hard (deepest review)' },
                { value: 'medium', label: 'Medium' },
                { value: 'easy', label: 'Easy (fast scan)' },
              ]}
              onChange={(v) => set(reviewTier, v)}
            />
            <Input
              label="Git Ref (optional)"
              placeholder="HEAD (default) or main"
              value={read(reviewGitRef)}
              onChange={(v) => set(reviewGitRef, v)}
            />
          </Grid>

          <Input
            label="Focus Area (optional)"
            placeholder="e.g. security, auth edge cases, concurrency"
            value={read(reviewFocus)}
            onChange={(v) => set(reviewFocus, v)}
          />

          <Row gap="sm" align="center">
            <Button
              variant="solid"
              tone="accent"
              icon="play"
              disabled={isReviewing || !s.workspace}
              onPress={() => void runCrossReview()}
            >
              {isReviewing ? 'Reviewing diff...' : 'Run Cross-Model Review'}
            </Button>
            {isReviewing && <Spinner label="Running cross-model review" />}
          </Row>
        </Stack>
      </Card>

      {result && (
        <Card
          title={result.ok ? `Review by ${result.backend} (${result.vendor})` : 'Review Error'}
          description={
            result.ok
              ? `${result.durationMs}ms · ${result.secretCount} secret(s) redacted${result.consensus ? ' · consensus' : ''}`
              : undefined
          }
        >
          {result.ok ? (
            <Markdown content={result.output} />
          ) : (
            <Callout tone="danger" icon="error" title="Could not complete review">
              <Text size="sm">{result.error}</Text>
            </Callout>
          )}
        </Card>
      )}

      <Card title="Shadow Checkpoints (anvil_rewind)" description="Instant rollback points captured before delegated writes">
        {s.checkpoints.length === 0 ? (
          <EmptyState
            icon="branch"
            title="No shadow checkpoints yet"
            description="When Write Mode delegates edits, Anvil Router captures non-destructive git checkpoints here."
          />
        ) : (
          <Stack gap="xs">
            {s.checkpoints.slice(0, 6).map((cp) => (
              <Row key={cp.id} justify="between" align="center" gap="sm">
                <Stack gap="none">
                  <Text size="sm" weight="medium">
                    {cp.task || cp.id}
                  </Text>
                  <Text size="xs" muted>
                    {cp.id} · {cp.kind} · {cp.ts.slice(0, 19).replace('T', ' ')}
                  </Text>
                </Stack>
                <Button
                  size="xs"
                  variant="outline"
                  tone="warning"
                  disabled={isRewinding}
                  onPress={() => void rewindTo(cp.id)}
                >
                  Rewind
                </Button>
              </Row>
            ))}
          </Stack>
        )}
      </Card>
    </Stack>
  )
}

function SecurityTab({ s }: { s: Snapshot }) {
  const ledgerCols: TableColumn[] = [
    { key: 'kind', label: 'Type', width: 'sm' },
    { key: 'backend', label: 'Backend', width: 'sm' },
    { key: 'status', label: 'Status', width: 'xs' },
    { key: 'task', label: 'Task' },
  ]
  const ledgerRows: TableRow[] = s.ledger.recent.map((r, idx) => ({
    key: `${r.ts}-${idx}`,
    cells: {
      kind: r.kind,
      backend: r.backend || '—',
      status: r.cached ? 'cached' : r.ok ? 'ok' : 'fail',
      task: r.task || '—',
    },
  }))

  return (
    <Stack gap="md">
      <Card title="Live Security & DLP Alerts" description="Captured by Orca PreToolUse, PostToolUse & Prompt hooks">
        <Stack gap="sm">
          {s.alerts.length > 0 && (
            <Row justify="end">
              <Button size="xs" variant="ghost" icon="delete" onPress={() => void clearAlerts()}>
                Clear alerts
              </Button>
            </Row>
          )}
          {s.alerts.length === 0 ? (
            <EmptyState
              icon="check"
              title="All clear"
              description="No secret leaks, prompt-injection markers, or repo-policy violations recorded."
            />
          ) : (
            <Stack gap="xs">
              {s.alerts.slice(0, 10).map((a) => (
                <Callout
                  key={a.id}
                  tone={a.kind === 'prompt_injection' || a.kind === 'outbound_block' ? 'danger' : 'warning'}
                  title={`${a.kind} · ${a.agent || 'agent'}`}
                >
                  <Stack gap="none">
                    <Text size="sm">{a.message}</Text>
                    <Text size="xs" muted>
                      {a.ts.slice(0, 19).replace('T', ' ')}
                    </Text>
                  </Stack>
                </Callout>
              ))}
            </Stack>
          )}
        </Stack>
      </Card>

      <Card title="Recent Delegation & Review Ledger">
        <Table
          label="Anvil Router Ledger"
          columns={ledgerCols}
          rows={ledgerRows}
          emptyText="No routed tasks yet. Agents can call delegate_task, cross_review, or sidekick_fanout via MCP."
          maxHeight="md"
        />
      </Card>
    </Stack>
  )
}

export default function Panel() {
  const s = read(snap)
  const err = read(loadError)
  const msg = read(notice)
  const isLoading = read(loading)
  const isRefreshing = read(refreshing)

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm">
        <Row gap="xs" align="center">
          <Heading level={2}>Anvil Router</Heading>
          {s && <Badge tone={s.config.enabled ? 'success' : 'neutral'}>v{s.version}</Badge>}
        </Row>
        <Button
          size="xs"
          variant="outline"
          icon="refresh"
          disabled={isRefreshing}
          onPress={() => void refreshAll()}
        >
          {isRefreshing ? 'Probing...' : 'Refresh'}
        </Button>
      </Row>

      {err && (
        <Callout tone="danger" icon="error" title="Error">
          <Text size="sm">{err}</Text>
        </Callout>
      )}
      {msg && (
        <Callout tone="accent" icon="info">
          <Text size="sm">{msg}</Text>
        </Callout>
      )}

      {!s ? (
        isLoading ? (
          <Row gap="sm" align="center">
            <Spinner label="Loading Anvil Router" />
            <Text muted>Loading Anvil Router...</Text>
          </Row>
        ) : (
          <EmptyState icon="layers" title="Anvil Router unavailable" description="Click Refresh to reconnect to the worker." />
        )
      ) : (
        <Stack gap="sm">
          <Text size="xs" muted>
            {s.statusLine}
          </Text>
          <Separator />
          <Tabs
            label="Anvil Router sections"
            value={read(activeTab)}
            onChange={(v) => set(activeTab, v)}
          >
            <Tab value="overview" label="Overview" icon="activity">
              <OverviewTab s={s} />
            </Tab>
            <Tab value="backends" label="Backends" icon="plug">
              <BackendsTab s={s} />
            </Tab>
            <Tab value="review" label="Cross-Review" icon="code">
              <ReviewTab s={s} />
            </Tab>
            <Tab value="security" label="Security" icon="warning">
              <SecurityTab s={s} />
            </Tab>
          </Tabs>
        </Stack>
      )}
    </Stack>
  )
}
