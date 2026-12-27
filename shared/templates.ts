import type { BoardObject, BoardTemplateId } from './types.ts';

export const VALID_TEMPLATE_IDS: readonly BoardTemplateId[] = [
  'sprint-retro',
  'user-journey-map',
  'kanban',
  'flowchart',
] as const;

export function isValidTemplateId(value: unknown): value is BoardTemplateId {
  return (
    typeof value === 'string' &&
    (VALID_TEMPLATE_IDS as readonly string[]).includes(value)
  );
}

interface TemplateObjectInput {
  id?: string;
  type: BoardObject['type'];
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  title?: string;
  color?: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  zIndex?: number;
  parentId?: string | null;
  fromId?: string | null;
  toId?: string | null;
  fromSide?: BoardObject['fromSide'];
  toSide?: BoardObject['toSide'];
}

export function buildTemplateObjects(
  templateId: BoardTemplateId,
  options: {
    offsetX?: number;
    offsetY?: number;
    createdBy: string;
    generateId: () => string;
    now?: number;
  },
): BoardObject[] {
  const ox = Number.isFinite(options.offsetX) ? Number(options.offsetX) : 0;
  const oy = Number.isFinite(options.offsetY) ? Number(options.offsetY) : 0;
  const now = options.now ?? Date.now();
  const id = options.generateId;
  const by = options.createdBy;

  const base = (partial: TemplateObjectInput): BoardObject => ({
    ...partial,
    id: partial.id ?? id(),
    x: partial.x + ox,
    y: partial.y + oy,
    createdBy: by,
    updatedBy: by,
    createdAt: now,
    updatedAt: now,
  });

  if (templateId === 'sprint-retro') {
    const f1 = id();
    const f2 = id();
    const f3 = id();
    return [
      base({
        id: f1,
        type: 'frame',
        title: 'Went Well',
        x: 60,
        y: 80,
        width: 300,
        height: 440,
        fill: '#ecfdf5',
        stroke: '#10b981',
        strokeWidth: 2,
        zIndex: 0,
      }),
      base({
        id: f2,
        type: 'frame',
        title: 'To Improve',
        x: 400,
        y: 80,
        width: 300,
        height: 440,
        fill: '#fffbeb',
        stroke: '#f59e0b',
        strokeWidth: 2,
        zIndex: 0,
      }),
      base({
        id: f3,
        type: 'frame',
        title: 'Action Items',
        x: 740,
        y: 80,
        width: 300,
        height: 440,
        fill: '#eff6ff',
        stroke: '#3b82f6',
        strokeWidth: 2,
        zIndex: 0,
      }),
      base({
        type: 'sticky',
        parentId: f1,
        x: 90,
        y: 140,
        width: 240,
        height: 110,
        text: 'Zero-downtime deploy went smoothly',
        color: '#a7f3d0',
        fill: '#a7f3d0',
        zIndex: 1,
      }),
      base({
        type: 'sticky',
        parentId: f2,
        x: 430,
        y: 140,
        width: 240,
        height: 110,
        text: 'PR reviews queued up on Friday',
        color: '#fde68a',
        fill: '#fde68a',
        zIndex: 1,
      }),
      base({
        type: 'sticky',
        parentId: f3,
        x: 770,
        y: 140,
        width: 240,
        height: 110,
        text: 'Set up automated review reminders',
        color: '#bfdbfe',
        fill: '#bfdbfe',
        zIndex: 1,
      }),
    ];
  }

  if (templateId === 'user-journey-map') {
    const stages = ['Discover', 'Evaluate', 'Onboard', 'Adopt'];
    const objects: BoardObject[] = [];
    stages.forEach((stage, i) => {
      const frameId = id();
      const x = 60 + i * 280;
      objects.push(
        base({
          id: frameId,
          type: 'frame',
          title: stage,
          x,
          y: 80,
          width: 250,
          height: 380,
          fill: '#f8fafc',
          stroke: '#64748b',
          strokeWidth: 1.5,
          zIndex: 0,
        }),
        base({
          type: 'sticky',
          parentId: frameId,
          x: x + 20,
          y: 135,
          width: 210,
          height: 110,
          text: `${stage} goal`,
          color: '#fef08a',
          fill: '#fef08a',
          zIndex: 1,
        }),
        base({
          type: 'sticky',
          parentId: frameId,
          x: x + 20,
          y: 270,
          width: 210,
          height: 110,
          text: `${stage} pain point`,
          color: '#fecdd3',
          fill: '#fecdd3',
          zIndex: 1,
        }),
      );
    });
    return objects;
  }

  if (templateId === 'kanban') {
    const cols = [
      { title: 'Backlog', fill: '#f1f5f9', stroke: '#94a3b8', note: 'Define onboarding checklist', noteColor: '#e2e8f0' },
      { title: 'In Progress', fill: '#eff6ff', stroke: '#3b82f6', note: 'Ship realtime cursor sync', noteColor: '#bfdbfe' },
      { title: 'Done', fill: '#ecfdf5', stroke: '#10b981', note: 'Finalize WebSocket auth', noteColor: '#bbf7d0' },
    ];
    const objects: BoardObject[] = [];
    cols.forEach((col, i) => {
      const frameId = id();
      const x = 60 + i * 320;
      objects.push(
        base({
          id: frameId,
          type: 'frame',
          title: col.title,
          x,
          y: 80,
          width: 290,
          height: 440,
          fill: col.fill,
          stroke: col.stroke,
          strokeWidth: 2,
          zIndex: 0,
        }),
        base({
          type: 'sticky',
          parentId: frameId,
          x: x + 25,
          y: 140,
          width: 240,
          height: 110,
          text: col.note,
          color: col.noteColor,
          fill: col.noteColor,
          zIndex: 1,
        }),
      );
    });
    return objects;
  }

  // flowchart
  const startId = id();
  const processId = id();
  const decisionId = id();
  const endId = id();

  return [
    base({
      id: startId,
      type: 'ellipse',
      x: 100,
      y: 220,
      width: 150,
      height: 80,
      text: 'Start',
      fill: '#dcfce7',
      stroke: '#16a34a',
      strokeWidth: 2,
      zIndex: 1,
    }),
    base({
      id: processId,
      type: 'rect',
      x: 330,
      y: 220,
      width: 190,
      height: 80,
      text: 'Process Input',
      fill: '#dbeafe',
      stroke: '#2563eb',
      strokeWidth: 2,
      zIndex: 1,
    }),
    base({
      id: decisionId,
      type: 'rect',
      x: 600,
      y: 220,
      width: 190,
      height: 80,
      text: 'Validate Result',
      fill: '#fef3c7',
      stroke: '#d97706',
      strokeWidth: 2,
      zIndex: 1,
    }),
    base({
      id: endId,
      type: 'ellipse',
      x: 870,
      y: 220,
      width: 150,
      height: 80,
      text: 'Complete',
      fill: '#f3e8ff',
      stroke: '#9333ea',
      strokeWidth: 2,
      zIndex: 1,
    }),
    base({
      type: 'connector',
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      fromId: startId,
      toId: processId,
      fromSide: 'right',
      toSide: 'left',
      stroke: '#334155',
      strokeWidth: 2,
      zIndex: 2,
    }),
    base({
      type: 'connector',
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      fromId: processId,
      toId: decisionId,
      fromSide: 'right',
      toSide: 'left',
      stroke: '#334155',
      strokeWidth: 2,
      zIndex: 2,
    }),
    base({
      type: 'connector',
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      fromId: decisionId,
      toId: endId,
      fromSide: 'right',
      toSide: 'left',
      stroke: '#334155',
      strokeWidth: 2,
      zIndex: 2,
    }),
  ];
}
