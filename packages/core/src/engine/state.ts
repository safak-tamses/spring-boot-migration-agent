import type { NodeFileSystem } from '../util/fs.js';
import { PATHS } from './paths.js';
import type { EngineState, PhaseState } from './types.js';
import type { PlannedPhase } from '../planner/types.js';

export class StateStore {
  state: EngineState;
  private constructor(private readonly fs: NodeFileSystem, state: EngineState | undefined, private readonly now: () => Date) {
    this.state = state ?? { version: 1, phases: {}, updatedAt: now().toISOString() };
  }
  static async open(fs: NodeFileSystem, now: () => Date = () => new Date()): Promise<StateStore> {
    return new StateStore(fs, await fs.readJson<EngineState>(PATHS.state), now);
  }
  phase(p: PlannedPhase): PhaseState {
    let s = this.state.phases[p.key];
    if (!s) {
      s = { key: p.key, jump: p.jump, phase: p.phase, status: 'Pending', steps: {}, gateAttempts: [], restarts: [] };
      for (const st of p.steps) s.steps[st.id] = { id: st.id, status: 'Pending', attempts: 0 };
      this.state.phases[p.key] = s;
    }
    for (const st of p.steps) if (!s.steps[st.id]) s.steps[st.id] = { id: st.id, status: 'Pending', attempts: 0 };
    return s;
  }
  async save(): Promise<void> {
    this.state.updatedAt = this.now().toISOString();
    await this.fs.writeJson(PATHS.state, this.state);
  }
}
