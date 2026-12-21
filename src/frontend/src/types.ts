export interface ActiveConnection {
  id: number;
  protocol: string;
  address: string;
  port: number;
  remark: string;
  security: string;
  network: string;
  latency_ms?: number;
  egress_ip?: string;
  reason?: string;
  connected_at: string;
}

export interface OpenCodeInfo {
  installed: boolean;
  version?: string;
  binaryPath: string;
  configPath?: string;
  defaultModel?: string;
}

export interface PipelineMetrics {
  totalSelected: number;
  scanLimit: number | 'all';
  tcp: { completed: number; passed: number; failed: number };
  tunnel: { completed: number; passed: number; failed: number };
  opencode: { completed: number; passed: number; failed: number; model: string };
  currentCandidate?: string;
  bestCandidate?: {
    id: number;
    remark: string;
    protocol: string;
    tcpLatencyMs?: number;
    tunnelLatencyMs?: number;
  };
}

export interface SessionLease {
  leaseId: string;
  slotId: number;
  pid: number | null;
  cwd: string | null;
  label: string | null;
  createdAt: string;
  lastHeartbeatAt: string;
}

export type ProxySlotStatus = 'idle' | 'starting' | 'running' | 'degraded' | 'rotating';

export interface ProxySlot {
  slotId: number;
  label: string;
  socksPort: number;
  httpPort: number;
  status: ProxySlotStatus;
  pid: number | null;
  config: ActiveConnection | null;
  egressIp: string | null;
  latencyMs: number | null;
  reason: string | null;
  connectedAt: string | null;
  lastCheckedAt: string | null;
  consecutiveHealthFailures: number;
  leases: SessionLease[];
}

export interface StandbyNode {
  id: string;
  configId: number;
  protocol: string;
  address: string;
  port: number;
  remark: string;
  socksPort: number;
  httpPort: number;
  egressIp: string | null;
  latencyMs: number | null;
  pid: number | null;
  readyAt: string;
}

export interface IpCooldown {
  egressIp: string;
  configId: number | null;
  reason: string | null;
  retryAfterSeconds: number | null;
  resetAtUtc: string;
  resetStatus: 'confirmed' | 'estimated';
  remainingSeconds: number;
  createdAt: string;
}

export interface SystemStatus {
  phase:
    | 'idle'
    | 'discovering'
    | 'tcp_screening'
    | 'tunnel_verification'
    | 'opencode_verification'
    | 'testing'
    | 'success'
    | 'rate_limited'
    | 'auth_error'
    | 'failed'
    | 'exhausted'
    | 'stopped';
  isRunning: boolean;
  message: string;
  activeConnection: ActiveConnection | null;
  slots?: ProxySlot[];
  slotCount?: number;
  autoFailoverEnabled?: boolean;
  healthCheckIntervalSeconds?: number;
  standbyPool?: StandbyNode[];
  standbyPoolSize?: number;
  cooldowns?: IpCooldown[];
  gatewayMaxRetries?: number;
  opencode: OpenCodeInfo;
  normalIp: string;
  socksPort: string;
  httpPort: string;
  scanCandidateLimit?: string | number;
  verificationModel?: string;
  approvedFreeModels?: string[];
  pipelineMetrics?: PipelineMetrics;
  stats: {
    totalConfigs: number;
    workingCount: number;
    failedCount: number;
    untestedCount: number;
  };
}

export interface CandidateItem {
  id: number;
  protocol: 'vless' | 'vmess' | 'trojan' | 'ss';
  address: string;
  port: number;
  remark: string;
  security: string;
  network: string;
  last_tested_at?: string;
  last_latency_ms?: number;
  last_status: 'untested' | 'working' | 'failed' | 'rate_limited';
  consecutive_failures: number;
  success_count: number;
  is_active: number;
  created_at: string;
}

export interface SourceItem {
  id: number;
  name: string;
  url: string;
  enabled: number;
  last_fetched_at: string | null;
  fetch_status: string | null;
  config_count: number;
}
