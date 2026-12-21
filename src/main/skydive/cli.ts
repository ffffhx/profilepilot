import type { Readable } from 'node:stream';
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from '../profilepilot-management-protocol';
import { handleControlCliDiscovery, type ControlCliCommands } from '../control-cli-contract';
import type {
  SkydiveConfigPatch,
  SkydiveCoordSpace,
  SkydiveDrawingInput,
  SkydiveManagementCommand,
  SkydivePointerPace,
  SkydiveReasoningEffort
} from '../../shared/skydive';

export const skydiveCommands: ControlCliCommands = {
  status: { summary: '查看 Skydive 浮窗、快捷键、屏幕标注与共享光标状态', options: ['--json'], example: ['status'] },
  show: { summary: '显示 Blossom 液态玻璃浮窗', options: ['--json'], example: ['show'] },
  hide: { summary: '隐藏 Blossom 浮窗', options: ['--json'], example: ['hide'] },
  toggle: { summary: '切换 Blossom 浮窗显示/隐藏', options: ['--json'], example: ['toggle'] },
  draw: {
    summary: '在屏幕上绘制 Skydive Ink 标注（circle/rect/line/arrow/platter/polyline/label）',
    options: ['--json', '--space', '--ttl-ms', '--params', '--params-stdin'],
    example: ['draw', 'circle 640,360,80 #3566F0 width 4 id hero'],
    notes: [
      '支持 Skydive DSL 文本或 --params/--params-stdin JSON。',
      'DSL 示例：circle 640,360,80 #3566F0 id c1 | arrow 300,300,520,340 red | rect 100,100,400,260 #3566F0 | platter 120,120,420,240 | label 640,260 #3566F0 emphasized : 点击这里',
      '--space 支持 screen（默认屏幕坐标）、normalized（0..1000 归一化坐标）、window（相对当前已占用桌面窗口）。'
    ]
  },
  erase: { summary: '按 ID 清除一条屏幕标注', options: ['--json', '--id'], required: ['--id'], example: ['erase', '--id', 'hero'] },
  clear: { summary: '清除全部屏幕标注', options: ['--json'], example: ['clear'] },
  cursor: {
    summary: '移动、点击反馈或隐藏 Skydive 共享控制 Agent 光标',
    options: ['--json', '--x', '--y', '--click', '--label', '--pace', '--space', '--hide'],
    example: ['cursor', '--x', '640', '--y', '360', '--click', '--label', '点击提交']
  },
  config: {
    summary: '配置 Skydive 快捷键、移动节奏、虚拟光标或默认推理强度',
    options: ['--json', '--shortcut', '--pace', '--cursor', '--effort'],
    example: ['config', '--pace', 'balanced', '--cursor', 'on']
  },
  submit: {
    summary: '通过 Skydive 快速提交任务或向当前运行中任务发送转向指令',
    options: ['--json', '--profile', '--steer', '--effort'],
    example: ['submit', '帮我把当前页面里的表格整理成 Markdown']
  }
};

export const skydiveHelp = `ppilot skydive · Blossom 浮窗、屏幕 Ink 标注与共享控制光标
  status [--json]                                  查看 Skydive 浮窗、标注与光标状态
  show | hide | toggle [--json]                    显示 / 隐藏 / 切换 Blossom 液态玻璃浮窗
  draw "<DSL>" [--space screen|normalized|window]  在屏幕上绘制标注（也支持 --params / --params-stdin）
       [--ttl-ms 15000]
  erase --id NAME [--json]                         按 ID 移除一条标注
  clear [--json]                                   清除全部屏幕标注
  cursor --x X --y Y [--click] [--label TEXT]      显示/移动共享控制 Agent 光标
         [--pace balanced|deliberate|fast] [--hide]
  config [--shortcut Alt+Space] [--cursor on|off]  修改 Skydive 设置
         [--pace balanced|deliberate|fast]
         [--effort instant|low|medium|high|extra-high]
  submit "<PROMPT>" [--profile ID] [--steer]       从 Skydive 发起任务或转向运行中的任务

Skydive Ink DSL 语法：
  circle CX,CY,R [COLOR] [fill COLOR] [stroke COLOR] [width N] [id NAME]
  rect X1,Y1,X2,Y2 [COLOR] [fill COLOR] [stroke COLOR] [width N] [radius N] [id NAME]
  line X1,Y1,X2,Y2 [COLOR] [stroke COLOR] [width N] [id NAME]
  arrow X1,Y1,X2,Y2 [COLOR] [stroke COLOR] [width N] [id NAME]
  platter X1,Y1,X2,Y2 [tint COLOR] [radius N] [id NAME]
  polyline X1,Y1 X2,Y2 ... [COLOR] [stroke COLOR] [width N] [id NAME]
  label X,Y [COLOR] [size N] [emphasized] [id NAME] : TEXT
`;

type RequestFn = (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>;

export async function runSkydiveCli(
  rawArgs: string[],
  request: RequestFn,
  io: Pick<NodeJS.Process, 'stdout' | 'stderr'> = process,
  input: Readable = process.stdin
): Promise<number> {
  const json = rawArgs.includes('--json');
  const write = (value: unknown) => io.stdout.write(JSON.stringify(value, null, json ? undefined : 2) + '\n');
  try {
    if (handleControlCliDiscovery('skydive', rawArgs, skydiveCommands, io)) return 0;
    if (!rawArgs.length || rawArgs[0] === '--help' || rawArgs[0] === '-h' || rawArgs[0] === 'help') {
      io.stdout.write(skydiveHelp);
      return 0;
    }

    const method = rawArgs[0];
    if (!Object.hasOwn(skydiveCommands, method)) {
      throw new Error(`未知 Skydive 命令：${method}`);
    }

    const options = new Map<string, string | true>();
    const positionals: string[] = [];
    const boolFlags = new Set(['--json', '--params-stdin', '--click', '--hide', '--steer']);
    const valueFlags = new Set(['--space', '--ttl-ms', '--ttl', '--params', '--id', '--x', '--y', '--label', '--pace', '--shortcut', '--cursor', '--effort', '--profile']);

    for (let i = 1; i < rawArgs.length; i++) {
      const arg = rawArgs[i];
      if (!arg.startsWith('--')) {
        positionals.push(arg);
        continue;
      }
      const eq = arg.indexOf('=');
      const key = eq < 0 ? arg : arg.slice(0, eq);
      if (!boolFlags.has(key) && !valueFlags.has(key)) throw new Error(`未知参数：${key}`);
      if (boolFlags.has(key)) {
        if (eq >= 0) throw new Error(`${key} 是布尔开关，不接受值。`);
        options.set(key, true);
      } else {
        const val = eq < 0 ? rawArgs[++i] : arg.slice(eq + 1);
        if (val === undefined || val === '') throw new Error(`${key} 需要值。`);
        options.set(key, val);
      }
    }

    let command: SkydiveManagementCommand;
    if (method === 'status' || method === 'show' || method === 'hide' || method === 'toggle' || method === 'clear') {
      command = { action: 'skydive', method };
    } else if (method === 'erase') {
      const id = String(options.get('--id') || positionals[0] || '').trim();
      if (!id) throw new Error('erase 需要 --id NAME。');
      command = { action: 'skydive', method: 'erase', id };
    } else if (method === 'draw') {
      const space = options.get('--space') as SkydiveCoordSpace | undefined;
      if (space && !['screen', 'normalized', 'window'].includes(space)) {
        throw new Error('--space 仅支持 screen、normalized 或 window。');
      }
      const ttlRaw = options.get('--ttl-ms') ?? options.get('--ttl');
      const ttlMs = ttlRaw !== undefined ? Number(ttlRaw) : undefined;
      if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
        throw new Error('--ttl-ms 必须是正整数毫秒。');
      }
      let drawing: SkydiveDrawingInput | undefined;
      let dsl: string | undefined;
      if (options.has('--params') || options.has('--params-stdin')) {
        let text = '';
        if (options.has('--params')) {
          text = String(options.get('--params'));
        } else {
          const chunks: Buffer[] = [];
          for await (const chunk of input) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          text = Buffer.concat(chunks).toString('utf8');
        }
        drawing = JSON.parse(text.replace(/^\uFEFF/, '')) as SkydiveDrawingInput;
      } else {
        dsl = positionals.join(' ').trim();
        if (!dsl) throw new Error('draw 需要提供 DSL 字符串（例如：circle 640,360,80 #3566F0）或 --params JSON。');
      }
      command = { action: 'skydive', method: 'draw', ...(dsl ? { dsl } : {}), ...(drawing ? { drawing } : {}), ...(space ? { space } : {}), ...(ttlMs ? { ttlMs } : {}) };
    } else if (method === 'cursor') {
      const hide = options.has('--hide');
      const x = options.has('--x') ? Number(options.get('--x')) : undefined;
      const y = options.has('--y') ? Number(options.get('--y')) : undefined;
      const pace = options.get('--pace') as SkydivePointerPace | undefined;
      const space = options.get('--space') as SkydiveCoordSpace | undefined;
      if (!hide && (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y))) {
        throw new Error('cursor 需要 --x 和 --y 数值坐标，或使用 --hide 隐藏。');
      }
      command = {
        action: 'skydive',
        method: 'cursor',
        ...(hide ? { hide: true } : { x, y }),
        ...(options.has('--click') ? { click: true } : {}),
        ...(options.has('--label') ? { label: String(options.get('--label')) } : {}),
        ...(pace ? { pace } : {}),
        ...(space ? { space } : {})
      };
    } else if (method === 'config') {
      const patch: SkydiveConfigPatch = {};
      if (options.has('--shortcut')) patch.shortcut = String(options.get('--shortcut'));
      if (options.has('--pace')) {
        const pace = String(options.get('--pace')) as SkydivePointerPace;
        if (!['balanced', 'deliberate', 'fast'].includes(pace)) throw new Error('--pace 仅支持 balanced、deliberate 或 fast。');
        patch.pace = pace;
      }
      if (options.has('--cursor')) {
        const raw = String(options.get('--cursor')).toLowerCase();
        if (raw === 'on' || raw === 'true' || raw === '1') patch.cursorEnabled = true;
        else if (raw === 'off' || raw === 'false' || raw === '0') patch.cursorEnabled = false;
        else throw new Error('--cursor 仅支持 on 或 off。');
      }
      if (options.has('--effort')) {
        const effort = String(options.get('--effort')) as SkydiveReasoningEffort;
        if (!['instant', 'low', 'medium', 'high', 'extra-high'].includes(effort)) {
          throw new Error('--effort 仅支持 instant、low、medium、high 或 extra-high。');
        }
        patch.reasoningEffort = effort;
      }
      command = { action: 'skydive', method: 'config', patch };
    } else {
      const prompt = positionals.join(' ').trim();
      if (!prompt) throw new Error('submit 需要提供任务描述文本。');
      const effort = options.get('--effort') as SkydiveReasoningEffort | undefined;
      command = {
        action: 'skydive',
        method: 'submit',
        prompt,
        ...(options.has('--profile') ? { profileId: String(options.get('--profile')) } : {}),
        ...(options.has('--steer') ? { steer: true } : {}),
        ...(effort ? { reasoningEffort: effort } : {})
      };
    }

    let response: ProfilePilotManagementResponse;
    try {
      response = await request(command);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      write({ ok: false, error: { code: 'PROFILEPILOT_UNAVAILABLE', message } });
      return 69;
    }
    if (!response.ok) {
      write({ ok: false, error: response.error });
      return 1;
    }
    write({ ok: true, data: response.data });
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    write({ ok: false, error: { code: 'SKYDIVE_INVALID_ARGUMENTS', message } });
    return 2;
  }
}
