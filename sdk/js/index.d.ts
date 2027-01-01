// Types for the Keystamp JavaScript SDK.
import type { EventEmitter } from 'node:events';

export type Reason =
  | 'no_key' | 'invalid_key' | 'banned' | 'expired' | 'hwid_mismatch' | 'seat_limit' | 'concurrent_limit'
  | 'not_activated' | 'release_limit' | 'offline_active' | 'locked' | 'no_trial' | 'trial_limit' | 'bad_session' | 'bad_request' | 'tampered' | 'offline_not_allowed' | 'offline'
  | 'grace_expired' | 'rate_limited' | 'clock' | 'bad_signature' | 'bad_file' | 'ip_limit' | 'blocked' | 'bad_response' | 'replay'
  | (string & {});

export class LicenseError extends Error {
  constructor(reason: Reason, message?: string);
  /** Machine-readable code. */
  reason: Reason;
  /** A sentence you can show your customer as-is. */
  userMessage: string;
  /** True when the server definitely said no (not just "couldn't reach it"). */
  readonly isRefusal: boolean;
}

export interface UpdateInfo { version: string; sha256: string; size: number; notes: string }

/** JSON values, as the server stores them (metadata is a JSON object of at most 2 KB). */
export type JsonValue = string | number | boolean | null | Array<JsonValue> | { [key: string]: JsonValue };
export type Metadata = { [key: string]: JsonValue };

export interface LicenseInfo {
  plan: string;
  kind: 'perpetual' | 'subscription' | 'trial' | string;
  features: Array<string>;
  /** Custom fields the seller set on the policy or key (signed with the reply). */
  meta: Metadata;
  expires: Date | null;
  secret: Buffer;
  epoch: number;
  seats: number;
  seatsUsed: number;
  concurrent: number;
  heartbeatSec: number;
  /** A newer release this key may download, when `version` was passed to the client. */
  update: UpdateInfo | null;
}

export interface License extends LicenseInfo {
  key: string;
  /** True when this came from the offline cache because the server was unreachable. */
  offline: boolean;
  offlineUntil: Date | null;
  has(feature: string): boolean;
}

export interface KeystampOptions {
  server: string;
  product: string;
  /** The product's 32-byte Ed25519 public key, base64. */
  publicKey: string;
  /** Names the folder the license is remembered in. Defaults to the product id. */
  appName?: string;
  /** How long a cached approval works with no internet. Default 7; 0 turns caching off. */
  offlineGraceDays?: number;
  cacheDir?: string;
  machineId?: string;
  /** Re-check in the background. Default true. */
  heartbeat?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Your app's current version. The server then reports a newer release as `license.update`. */
  version?: string;
  /** Release branch to compare against. Default 'stable'. */
  branch?: string;
}

export class Keystamp extends EventEmitter {
  constructor(options: KeystampOptions);
  readonly client: LicenseClient;
  readonly machineId: string;
  readonly cacheFile: string;
  readonly savedKey: string | null;
  license: License | null;
  /** `replaces`: the Lemon Squeezy instance id an older version of your app saved here. This machine takes over its seat. */
  activate(key: string, options?: { replaces?: string }): Promise<License>;
  check(key?: string): Promise<License>;
  startTrial(): Promise<License>;
  /** Sign out. If the seat couldn't be given back this rejects and keeps the key, so you can call it again. */
  deactivate(): Promise<void>;
  close(): Promise<void>;
  /** Ends the background checks. An activate() or check() still waiting rejects with 'not_activated'. */
  stop(): void;
  on(event: 'revoked', listener: (err: LicenseError) => void): this;
  on(event: 'change', listener: (lic: License) => void): this;
  on(event: 'offline', listener: (lic: License) => void): this;
}

export interface OfflineLicenseInfo {
  key: string; plan: string; kind: string; features: Array<string>; meta: Metadata; expires: Date | null; validUntil: Date;
}

export class LicenseClient {
  constructor(options: { server: string; product: string; publicKey: string; fetchImpl?: typeof fetch; timeoutMs?: number; version?: string; branch?: string });
  /** `replaces`: the Lemon Squeezy instance id an older version of your app saved here. This machine takes over its seat. */
  activate(key: string, machineId: string, options?: { replaces?: string }): Promise<LicenseInfo>;
  /** Leave `proof` out: a valid one must cover a nonce made inside this call, so no value you pass can match. */
  heartbeat(key: string, machineId: string, proof?: string): Promise<Pick<LicenseInfo, 'plan' | 'kind' | 'features' | 'meta' | 'expires' | 'secret' | 'update'>>;
  deactivate(key: string, machineId: string): Promise<true>;
  startTrial(machineId: string): Promise<{ key: string; expires: Date | null; existing: boolean }>;
  requestOfflineLicense(key: string, machineId: string): Promise<string>;
  verifyLicenseFile(fileText: string, machineId: string, now?: Date): OfflineLicenseInfo;
  startHeartbeat(key: string, machineId: string, opts?: { intervalSec?: number; maxMissed?: number; onRevoked?: (e: LicenseError) => void; onOk?: (r: unknown) => void }): NodeJS.Timeout;
  stopHeartbeat(): void;
}

export function machineId(product: string, fallbackDir?: string): string;
export function defaultCacheDir(appName: string): string;
/** A sentence for your customer. `lang` is 'en' (default), 'fi', 'es', 'pl' or 'zh'; otherwise the language set with setLanguage. */
export function explain(reason: Reason, lang?: string): string;
/** Sets the language of `explain()` and `LicenseError.userMessage` (default 'en'; missing text falls back to English). */
export function setLanguage(lang: string): void;
export function unseal(blob: { nonce: Buffer; data: Buffer; tag: Buffer }, K: Buffer, magic?: string): Buffer | null;
