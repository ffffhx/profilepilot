import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PhoneActionResult } from '../../shared/phones';
import { resolveProfilePilotHomeDir } from '../profilepilot-home';
import { phoneFailure } from './errors';

export interface SavedPhoneScreenshot {
  path: string;
  metadata: Record<string, unknown>;
}

/** Save a screenshot payload to disk using exclusive create (wx) so stdout never carries base64 and existing files are never overwritten. */
export async function savePhoneScreenshotFile(
  image: Record<string, unknown> | undefined,
  output?: string,
  home = resolveProfilePilotHomeDir()
): Promise<SavedPhoneScreenshot> {
  const mime = typeof image?.mime === 'string' ? image.mime : '';
  const base64 = typeof image?.base64 === 'string' ? image.base64 : undefined;
  if (!['image/png', 'image/jpeg'].includes(mime) || base64 === undefined) {
    throw phoneFailure('PHONE_INVALID_REQUEST', '此操作未返回截图。');
  }
  const ext = mime === 'image/jpeg' ? '.jpg' : '.png';
  const destination = output ? path.resolve(output) : path.join(home, '.profilepilot', 'phone', 'artifacts', randomUUID() + ext);
  if (!output) await fs.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fs.writeFile(destination, Buffer.from(base64, 'base64'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw phoneFailure('PHONE_INVALID_REQUEST', `截图目标文件已存在，不会覆盖：${destination}`);
    }
    throw error;
  }
  const { base64: _dropped, ...rest } = image!;
  return { path: destination, metadata: { ...rest, path: destination } };
}

/** Keep binary images out of CLI text; a file error cannot turn input into failure. */
export async function savePhoneFeedbackImage(value: PhoneActionResult, output?: string, home = resolveProfilePilotHomeDir()): Promise<PhoneActionResult> {
  const image = value.observation as { base64?: string; mime?: string } | undefined;
  if (value.actionOutcome !== 'completed' || typeof image?.base64 !== 'string') return value;
  try {
    if (image.mime !== 'image/png') throw new Error('Invalid image');
    const saved = await savePhoneScreenshotFile(image as Record<string, unknown>, output, home);
    return { ...value, observation: saved.metadata };
  } catch {
    return { ...value, observationStatus: 'unavailable', observation: undefined, nextStep: 'observe-or-check-control',
      observationError: { code: 'PHONE_OBSERVATION_WRITE_FAILED', message: '动作已执行，但操作后的截图未保存。请重新截图，不要重复动作。' } };
  }
}
