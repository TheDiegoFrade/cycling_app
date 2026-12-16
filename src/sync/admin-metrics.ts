// Solo administradores: datos crudos para Admin → Métricas (función
// admin-metrics). El cálculo está en core/admin-metrics.ts.
import type { MetricsInput } from '../core/admin-metrics';
import { supabase } from '../supabase/client';

export async function fetchMetricsInput(): Promise<{ data?: MetricsInput; error?: string }> {
  if (!supabase) return { error: 'failed' };
  const { data, error } = await supabase.functions.invoke('admin-metrics', { body: {} });
  if (!error && data && Array.isArray(data.users)) return { data: data as MetricsInput };
  return { error: data?.error ?? (error instanceof Error ? error.message : 'failed') };
}
