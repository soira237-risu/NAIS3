/** 파일 → data: URL 전체 (`data:image/png;base64,…`). 읽기 실패·중단이면 거부한다 */
export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('File read failed'))
    reader.onabort = () => reject(new Error('File read aborted'))
    reader.readAsDataURL(file)
  })
}
