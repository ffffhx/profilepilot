import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { SKYDIVE_CHANNEL, SKYDIVE_CHANGED, type SkydiveApi, type SkydiveSnapshot } from './shared/skydive';

const skydiveApi: SkydiveApi = {
  status: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'status'),
  show: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'show'),
  hide: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'hide'),
  toggle: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'toggle'),
  draw: input => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'draw', input),
  erase: id => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'erase', { id }),
  clear: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'clear'),
  cursor: input => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'cursor', input),
  configure: patch => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'config', patch),
  submitPrompt: input => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'submit', input),
  taskControl: action => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'task-control', { action }),
  desktopControl: action => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'desktop-control', { action }),
  setVoiceState: (active, level = 0) => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'voice-state', { active, level }),
  setOverlayInteractive: interactive => ipcRenderer.send('skydive:overlay-interactive', Boolean(interactive)),
  openMainWindow: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'open-main'),
  onChanged: listener => {
    const handler = (_event: IpcRendererEvent, snapshot: SkydiveSnapshot) => listener(snapshot);
    ipcRenderer.on(SKYDIVE_CHANGED, handler);
    return () => ipcRenderer.removeListener(SKYDIVE_CHANGED, handler);
  }
};

contextBridge.exposeInMainWorld('skydive', skydiveApi);
