import { b64urlDecode, b64urlEncode, timingSafeEqual, utf8 } from "../util/encoding";

export interface PasswordHash {
  hash: string;
  salt: string;
  iterations: number;
}

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 256;

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string, iterations: number): Promise<PasswordHash> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return { hash: b64urlEncode(hash), salt: b64urlEncode(salt), iterations };
}

export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  const actual = await pbkdf2(password, b64urlDecode(stored.salt), stored.iterations);
  return timingSafeEqual(actual, b64urlDecode(stored.hash));
}

export function validatePasswordStrength(password: unknown): string {
  if (typeof password !== "string") throw new Error("密码必须是字符串");
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`密码至少 ${MIN_PASSWORD_LENGTH} 位`);
  if (password.length > MAX_PASSWORD_LENGTH) throw new Error("密码过长");
  return password;
}
