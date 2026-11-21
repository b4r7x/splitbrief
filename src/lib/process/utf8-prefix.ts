export function takeUtf8PrefixBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';

  let bytes = 0;
  let result = '';
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (bytes + charBytes > maxBytes) break;
    result += char;
    bytes += charBytes;
  }
  return result;
}
