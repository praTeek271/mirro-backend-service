export interface ParsedCluster {
  title: string;
  objectIds: string[];
}

export interface ParsedDiagramNode {
  key: string;
  label: string;
  shape: 'rect' | 'ellipse';
}

export interface ParsedDiagramEdge {
  from: string;
  to: string;
  label?: string;
}

export function parseOutputText(outputText: string | undefined, operation: string): string {
  const text = outputText?.trim();
  if (!text) throw new Error(`Gemini returned an empty ${operation} response.`);
  return text;
}

export function parseJsonOutput<T>(raw: string, operation: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`Gemini returned invalid JSON for ${operation}.`);
  }
}

export function normalizeClusters(
  parsed: { clusters?: Array<{ title?: unknown; objectIds?: unknown }> },
  validIds: Set<string>,
): ParsedCluster[] {
  return (parsed.clusters ?? [])
    .map((cluster) => ({
      title: String(cluster.title || 'Cluster').slice(0, 80),
      objectIds: (Array.isArray(cluster.objectIds) ? cluster.objectIds : [])
        .filter((id): id is string => typeof id === 'string')
        .filter((id) => validIds.has(id)),
    }))
    .filter((cluster) => cluster.objectIds.length > 0);
}

export function normalizeDiagram(parsed: {
  nodes?: Array<{ key?: unknown; label?: unknown; shape?: unknown }>;
  edges?: Array<{ from?: unknown; to?: unknown; label?: unknown }>;
}): { nodes: ParsedDiagramNode[]; edges: ParsedDiagramEdge[] } {
  const nodes = (parsed.nodes ?? [])
    .slice(0, 10)
    .map((node) => ({
      key: String(node.key ?? '').trim(),
      label: String(node.label ?? '').trim().slice(0, 80),
      shape: node.shape === 'ellipse' ? ('ellipse' as const) : ('rect' as const),
    }))
    .filter((node) => node.key && node.label);

  const edges = (parsed.edges ?? [])
    .map((edge) => ({
      from: String(edge.from ?? '').trim(),
      to: String(edge.to ?? '').trim(),
      label: edge.label === undefined ? undefined : String(edge.label).slice(0, 40),
    }))
    .filter((edge) => edge.from && edge.to);

  return { nodes, edges };
}
