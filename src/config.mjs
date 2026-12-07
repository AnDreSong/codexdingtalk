import { homedir } from 'node:os';
import { join } from 'node:path';

export const stateDir = process.env.CODEX_CHANNELS_STATE || join(homedir(), '.codex-channels');
export const socketPath = join(stateDir, 'control.sock');
export const platforms = ['dingtalk', 'feishu'];
