import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

const MAX_UPLOAD_FILE_BYTES = 100 * 1024 * 1024;
const MAX_SEND_IMAGE_BYTES = 20 * 1024 * 1024;
const UPLOAD_CHUNK_BYTES = 64 * 1024;

export class OneBotTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(message: string, timeoutMs: number) {
    super(message);
    this.name = 'OneBotTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export class OneBotConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OneBotConnectionError';
  }
}

export class OneBotApiError extends Error {
  readonly retcode: number;
  readonly status: string;
  readonly wording?: string;
  constructor(response: { status: string; retcode: number; wording?: string }) {
    super(response.wording || `OneBot API failed (retcode=${response.retcode})`);
    this.name = 'OneBotApiError';
    this.retcode = response.retcode;
    this.status = response.status;
    if (response.wording !== undefined) this.wording = response.wording;
  }
}

export interface OneBotApiResponse {
  status: 'ok' | 'failed' | 'async';
  retcode: number;
  data: unknown;
  wording?: string;
  echo?: unknown;
}

interface PendingRequest {
  resolve(res: OneBotApiResponse): void;
  reject(err: Error): void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

function appendAccessToken(rawUrl: string, token?: string): string {
  if (!token) return rawUrl;
  const url = new URL(rawUrl);
  if (!url.searchParams.has('access_token')) {
    url.searchParams.set('access_token', token);
  }
  return url.toString();
}

function parseApiResponse(raw: Record<string, unknown>): OneBotApiResponse {
  const status =
    raw.status === 'ok'
      ? 'ok'
      : raw.status === 'failed'
        ? 'failed'
        : raw.status === 'async'
          ? 'async'
          : null;
  if (!status) throw new Error('OneBot response status is missing or invalid');
  const retcode =
    typeof raw.retcode === 'number' && Number.isFinite(raw.retcode)
      ? raw.retcode
      : status === 'failed'
        ? -1
        : status === 'async'
          ? 1
          : 0;
  return {
    status,
    retcode,
    data: raw.data ?? null,
    echo: raw.echo,
    ...(typeof raw.wording === 'string' ? { wording: raw.wording } : {}),
  };
}

export class OneBotWsClient {
  readonly url: string;
  private readonly accessToken?: string;
  private readonly requestTimeoutMs: number;
  private socket: WebSocket | null = null;
  private opening: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private closedByUser = false;
  private seq = 0;
  private readonly pending = new Map<string, PendingRequest>();

  onOpen?: () => void;
  onClose?: (info: { code?: number; reason?: string }) => void;
  onError?: (error: Error) => void;
  onEvent?: (event: Record<string, unknown>) => void;

  constructor(options: { url: string; accessToken?: string; requestTimeoutMs?: number }) {
    this.url = options.url;
    if (options.accessToken) this.accessToken = options.accessToken;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  get isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  connect(): Promise<void> {
    if (this.opening) return this.opening;
    if (this.isOpen) return Promise.resolve();
    this.closedByUser = false;
    const target = appendAccessToken(this.url, this.accessToken);
    const socket = new WebSocket(target);
    this.socket = socket;

    const opened = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      socket.addEventListener('open', () => {
        if (this.socket !== socket) return;
        this.reconnectAttempts = 0;
        settle();
        this.onOpen?.();
      });

      socket.addEventListener('message', (ev) => {
        if (this.socket !== socket) return;
        this.handleMessage(ev.data);
      });

      socket.addEventListener('error', () => {
        if (this.socket !== socket) return;
        const err = new OneBotConnectionError(`OneBot WebSocket error on ${this.url}`);
        this.onError?.(err);
      });

      socket.addEventListener('close', (ev) => {
        if (this.socket !== socket) return;
        this.socket = null;
        this.opening = null;
        const err = new OneBotConnectionError(
          `OneBot WebSocket closed (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''})`,
        );
        settle(err);
        this.rejectAllPending(err);
        this.onClose?.({ code: ev.code, reason: ev.reason });
        if (!this.closedByUser) this.scheduleReconnect();
      });
    });

    this.opening = opened;
    return opened;
  }

  close(code = 1000, reason = 'normal'): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const err = new OneBotConnectionError('OneBot WebSocket client closed');
    const socket = this.socket;
    this.socket = null;
    this.opening = null;
    this.rejectAllPending(err);
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      try {
        socket.close(code, reason);
      } catch {
        // ignore close error
      }
    }
  }

  async call(action: string, params: Record<string, unknown> = {}, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    if (!this.isOpen) {
      await this.connect();
    }
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new OneBotConnectionError('OneBot WebSocket is not connected');
    }

    const echo = `aw-${++this.seq}-${randomUUID().slice(0, 8)}`;
    const payload = JSON.stringify({ action, params, echo });

    const res = await new Promise<OneBotApiResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(new OneBotTimeoutError(`OneBot action timed out (${timeoutMs}ms): ${action}`, timeoutMs));
      }, timeoutMs);

      this.pending.set(echo, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });

      try {
        socket.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(echo);
        reject(err instanceof Error ? err : new OneBotConnectionError(String(err)));
      }
    });

    if (res.status === 'failed' || res.retcode !== 0) {
      if (res.status !== 'async') {
        throw new OneBotApiError(res);
      }
    }
    return res.data;
  }

  async getLoginInfo(): Promise<{ user_id: string; nickname: string }> {
    const data = (await this.call('get_login_info')) as Record<string, unknown> | null;
    return {
      user_id: String(data?.user_id ?? ''),
      nickname: String(data?.nickname ?? ''),
    };
  }

  async sendPrivateMsg(userId: string | number, message: unknown): Promise<{ message_id?: string }> {
    const uid = Number(userId);
    const data = (await this.call('send_private_msg', {
      user_id: Number.isFinite(uid) ? uid : userId,
      message,
    })) as Record<string, unknown> | null;
    return data?.message_id != null ? { message_id: String(data.message_id) } : {};
  }

  async sendGroupMsg(groupId: string | number, message: unknown): Promise<{ message_id?: string }> {
    const gid = Number(groupId);
    const data = (await this.call('send_group_msg', {
      group_id: Number.isFinite(gid) ? gid : groupId,
      message,
    })) as Record<string, unknown> | null;
    return data?.message_id != null ? { message_id: String(data.message_id) } : {};
  }

  async getMsg(messageId: string | number): Promise<Record<string, unknown> | null> {
    const mid = Number(messageId);
    const data = await this.call('get_msg', {
      message_id: Number.isFinite(mid) ? mid : messageId,
    });
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  }

  async getImage(file: string): Promise<{ file?: string; url?: string } | null> {
    const data = await this.call('get_image', { file });
    if (!data || typeof data !== 'object') return null;
    const d = data as Record<string, unknown>;
    return {
      ...(typeof d.file === 'string' ? { file: d.file } : {}),
      ...(typeof d.url === 'string' ? { url: d.url } : {}),
    };
  }

  private async uploadViaStream(filePath: string): Promise<{ file_path: string; file_name: string }> {
    const abs = resolve(filePath);
    const info = await stat(abs);
    if (!info.isFile()) throw new TypeError(`文件不存在或不是普通文件: ${filePath}`);
    const blob = await openAsBlob(abs);
    const fileSize = blob.size;
    const filename = basename(abs);
    const streamId = randomUUID();
    const totalChunks = Math.max(1, Math.ceil(fileSize / UPLOAD_CHUNK_BYTES));
    let chunkIndex = 0;

    if (fileSize === 0) {
      await this.call('upload_file_stream', {
        stream_id: streamId,
        total_chunks: 1,
        file_size: 0,
        filename,
        chunk_index: 0,
        chunk_data: '',
      }, 60_000);
    } else {
      for (let offset = 0; offset < fileSize; offset += UPLOAD_CHUNK_BYTES) {
        const slice = Buffer.from(await blob.slice(offset, offset + UPLOAD_CHUNK_BYTES).arrayBuffer());
        await this.call('upload_file_stream', {
          stream_id: streamId,
          total_chunks: totalChunks,
          file_size: fileSize,
          filename,
          chunk_index: chunkIndex++,
          chunk_data: slice.toString('base64'),
        }, 60_000);
      }
    }

    const done = (await this.call('upload_file_stream', {
      stream_id: streamId,
      is_complete: true,
    }, 60_000)) as Record<string, unknown> | null;
    return {
      file_path: String(done?.file_path ?? abs),
      file_name: String(done?.file_name ?? filename),
    };
  }

  async uploadPrivateFile(userId: string | number, filePath: string): Promise<void> {
    const abs = resolve(filePath);
    const info = await stat(abs);
    if (!info.isFile()) throw new TypeError(`文件不存在或不是普通文件: ${filePath}`);
    if (info.size > MAX_UPLOAD_FILE_BYTES) {
      throw new Error(`文件过大（超过 100 MB 上限）: ${basename(abs)}`);
    }
    const uid = Number(userId);
    const targetId = Number.isFinite(uid) ? uid : userId;
    const name = basename(abs);
    try {
      await this.call('upload_private_file', { user_id: targetId, file: abs, name }, 60_000);
    } catch (err) {
      if (!(err instanceof OneBotApiError)) throw err;
      const uploaded = await this.uploadViaStream(abs);
      await this.call('upload_private_file', {
        user_id: targetId,
        file: uploaded.file_path,
        name: uploaded.file_name,
        upload_file: true,
      }, 60_000);
    }
  }

  async sendPrivateImage(userId: string | number, fileOrUrl: string): Promise<{ message_id?: string }> {
    const trimmed = fileOrUrl.trim();
    if (!trimmed) throw new TypeError('图片路径不能为空');
    const uid = Number(userId);
    const targetId = Number.isFinite(uid) ? uid : userId;
    if (/^(https?:\/\/|base64:\/\/)/i.test(trimmed)) {
      const data = (await this.call('send_private_msg', {
        user_id: targetId,
        message: [{ type: 'image', data: { file: trimmed } }],
      }, 45_000)) as Record<string, unknown> | null;
      return data?.message_id != null ? { message_id: String(data.message_id) } : {};
    }
    const abs = resolve(trimmed);
    const info = await stat(abs);
    if (!info.isFile()) throw new TypeError(`图片不存在或不是普通文件: ${fileOrUrl}`);
    if (info.size > MAX_SEND_IMAGE_BYTES) {
      throw new Error(`图片过大（超过 20 MB 上限）: ${basename(abs)}`);
    }
    const buf = await readFile(abs);
    const data = (await this.call('send_private_msg', {
      user_id: targetId,
      message: [{ type: 'image', data: { file: `base64://${buf.toString('base64')}` } }],
    }, 45_000)) as Record<string, unknown> | null;
    return data?.message_id != null ? { message_id: String(data.message_id) } : {};
  }

  private handleMessage(rawData: unknown): void {
    let text = '';
    if (typeof rawData === 'string') text = rawData;
    else if (rawData instanceof ArrayBuffer) text = Buffer.from(rawData).toString('utf8');
    else if (ArrayBuffer.isView(rawData)) {
      text = Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString('utf8');
    } else {
      text = String(rawData ?? '');
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;

    const echo = typeof parsed.echo === 'string' ? parsed.echo : null;
    if (echo && this.pending.has(echo)) {
      const entry = this.pending.get(echo)!;
      this.pending.delete(echo);
      try {
        entry.resolve(parseApiResponse(parsed));
      } catch (err) {
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      }
      return;
    }

    this.onEvent?.(parsed);
  }

  private rejectAllPending(err: Error): void {
    for (const [echo, entry] of this.pending.entries()) {
      this.pending.delete(echo);
      entry.reject(err);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closedByUser) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(this.reconnectAttempts, 5));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser) {
        this.connect().catch(() => {
          // onClose / onError handles next backoff
        });
      }
    }, delay);
  }
}
