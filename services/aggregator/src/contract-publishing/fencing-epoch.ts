import fs from 'fs';
import path from 'path';

export interface FencingEpochState {
  epoch: number;
  updatedAt: number;
  reason: string;
}

export class FencingEpochStore {
  private readonly file: string;
  private state: FencingEpochState = { epoch: 0, updatedAt: 0, reason: 'initial' };

  constructor(file = process.env.FENCING_EPOCH_FILE ?? path.join(process.env.HISTORY_DIR ?? 'data', 'fencing-epoch.json')) {
    this.file = file;
  }

  load(): FencingEpochState {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as FencingEpochState;
      if (Number.isInteger(parsed.epoch) && parsed.epoch >= this.state.epoch) this.state = parsed;
    } catch {
      // missing or unreadable file: keep the in-memory state
    }
    return { ...this.state };
  }

  save(state: FencingEpochState): void {
    this.state = { ...state };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, this.file);
    } catch {
      // the in-memory epoch remains authoritative for this process
    }
  }
}
