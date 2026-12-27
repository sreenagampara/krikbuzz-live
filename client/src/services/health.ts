export async function checkBackendHealth(): Promise<boolean> {
  const response = await fetch('/api/health');
  if (!response.ok) {
    throw new Error(`Backend returned ${response.status}`);
  }
  const data: unknown = await response.json();
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as Record<string, unknown>).status === 'ok'
  );
}
