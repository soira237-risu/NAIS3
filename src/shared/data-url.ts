/** The base64 payload of a data URL. A bare base64 string comes back unchanged */
export function stripDataUrl(value: string): string {
  return value.replace(/^data:[^,]+,/, '')
}
