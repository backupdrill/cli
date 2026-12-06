export function parseDecimal(s: string, what: string): bigint {
  // BigInt 本身会接受空白、前导零等写法,但链游标和桶号需要唯一的文本表示。
  if (typeof s !== "string" || !/^-?(0|[1-9][0-9]*)$/.test(s) || s === "-0") {
    throw new Error(`${what} must be a canonical decimal string`);
  }
  return BigInt(s);
}

export function formatDecimal(n: bigint): string {
  return n.toString(10);
}
