/// <reference lib="webworker" />
import type { TransferCommand } from '../../src/transfer/protocol';

// Synthetic transfer: owns the same per-task lock as the real worker, emits
// monotonically increasing progress, and never touches a network or filesystem.
const running = new Map<string, { stop: (type: 'paused' | 'canceled') => void }>();
self.onmessage = ({ data }: MessageEvent<TransferCommand | { type: 'attach-signing-port'; port: MessagePort }>) => {
  if (data.type === 'attach-signing-port') { data.port.close(); return; }
  if (data.type === 'download') {
    const { taskId } = data.job;
    void navigator.locks.request(`galiot-task-${taskId}`, { ifAvailable: true }, async lock => {
      if (!lock) return;
      let bytes = 0;
      await new Promise<void>(resolve => {
        const timer = setInterval(() => {
          bytes += 1;
          self.postMessage({ type: 'progress', taskId, bytesTransferred: bytes, speedBytesSec: 10 });
        }, 100);
        running.set(taskId, { stop: type => {
          clearInterval(timer);
          running.delete(taskId);
          self.postMessage(type === 'paused' ? { type, taskId, bytesTransferred: bytes } : { type, taskId });
          resolve();
        } });
      });
    }).finally(() => self.postMessage({ type: 'settled', taskId }));
  } else if (data.type === 'pause' || data.type === 'cancel') {
    running.get(data.taskId)?.stop(data.type === 'pause' ? 'paused' : 'canceled');
  }
};
