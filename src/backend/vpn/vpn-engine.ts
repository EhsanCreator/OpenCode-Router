import { SlotManager, ActiveConfigInfo, SlotConfigRow } from './slot-manager';

export type { ActiveConfigInfo };

/**
 * Backward-compatible facade over SlotManager targeting Slot 1.
 */
export class VpnEngine {
  private static instance: VpnEngine | null = null;
  private slotManager: SlotManager;
  private isTestingMode: boolean = false;

  private constructor() {
    this.slotManager = SlotManager.getInstance();
  }

  public static getInstance(): VpnEngine {
    if (!this.instance) {
      this.instance = new VpnEngine();
    }
    return this.instance;
  }

  public getBinaryPath(): string {
    return this.slotManager.getBinaryPath();
  }

  public isRunning(): boolean {
    return this.slotManager.isSlotRunning(1);
  }

  public getActiveConfig(): ActiveConfigInfo | null {
    return this.slotManager.getActiveConfig(1);
  }

  public setTestingMode(val: boolean): void {
    this.isTestingMode = val;
  }

  /**
   * Start proxy with given configuration on Slot 1.
   */
  public async start(
    configRow: SlotConfigRow,
    socksPort: number = 10808,
    httpPort: number = 10809,
    isTesting: boolean = false
  ): Promise<boolean> {
    return this.slotManager.startSlot(1, configRow, isTesting, { socksPort, httpPort });
  }

  /**
   * Stop the running Slot 1 VPN engine process.
   */
  public async stop(): Promise<void> {
    await this.slotManager.stopSlot(1);
  }

  /**
   * Lock in a verified candidate as the active connection on Slot 1.
   */
  public lockActiveConfig(
    configRow: {
      id: number;
      protocol: string;
      address: string;
      port: number;
      remark: string;
      security: string;
      network: string;
    },
    latencyMs?: number,
    egressIp?: string,
    reason?: string
  ): void {
    this.slotManager.lockSlotConfig(1, configRow, latencyMs, egressIp, reason);
  }
}
