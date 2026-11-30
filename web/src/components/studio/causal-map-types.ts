export interface CausalMapNode {
  id: string;
  col: 0 | 1 | 2;
  row: number;
  title: string;
  sub: string;
  kind: string;
  status: string;
  desc: string;
  taskId?: string;
  jumpTab?: 'history' | 'artifacts' | 'audit';
}

export interface CausalMapEdge {
  from: string;
  to: string;
  active: boolean;
  label?: string;
}

export function computeCausalLineage(selId: string, edges: CausalMapEdge[]) {
  const litNodes = new Set<string>([selId]);
  const litEdges = new Set<number>();

  const up = new Set<string>([selId]);
  let changed = true;
  while (changed) {
    changed = false;
    edges.forEach((e, idx) => {
      if (up.has(e.to)) {
        litEdges.add(idx);
        if (!up.has(e.from)) {
          up.add(e.from);
          litNodes.add(e.from);
          changed = true;
        }
      }
    });
  }

  const down = new Set<string>([selId]);
  changed = true;
  while (changed) {
    changed = false;
    edges.forEach((e, idx) => {
      if (down.has(e.from)) {
        litEdges.add(idx);
        if (!down.has(e.to)) {
          down.add(e.to);
          litNodes.add(e.to);
          changed = true;
        }
      }
    });
  }
  return { litNodes, litEdges };
}
