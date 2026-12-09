import { b64urlDecode, b64urlEncode, timingSafeEqual, utf8 } from "../util/encoding";

export interface PasswordHash {
  hash: string;
  salt: string;
  iterations: number;
}

export const MIN_PASSWORD_LENGTH = 8;
/** Replacing a generated initial password requires a longer secret. */
export const MIN_REPLACEMENT_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

const PW_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const PW_LOWER = "abcdefghijkmnopqrstuvwxyz";
const PW_DIGITS = "23456789";
const PW_SYMBOLS = "!@#$%^*-_+=";

function pickChar(alphabet: string): string {
  const max = 256 - (256 % alphabet.length);
  let n = 0;
  do {
    n = crypto.getRandomValues(new Uint8Array(1))[0];
  } while (n >= max);
  return alphabet[n % alphabet.length];
}

/** 20-character password from a CSPRNG. Skips ambiguous glyphs (0/O, 1/l/I). */
export function generatePassword(length = 20): string {
  const sets = [PW_UPPER, PW_LOWER, PW_DIGITS, PW_SYMBOLS];
  const all = sets.join("");
  const chars = sets.map((set) => pickChar(set));
  while (chars.length < length) chars.push(pickChar(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const span = i + 1;
    const max = 256 - (256 % span);
    let n = 0;
    do {
      n = crypto.getRandomValues(new Uint8Array(1))[0];
    } while (n >= max);
    const j = n % span;
    const swap = chars[i];
    chars[i] = chars[j];
    chars[j] = swap;
  }
  return chars.join("");
}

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
