import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import * as Y from 'yjs';
import type {
  AIJob,
  AIJobStatus,
  AIJobType,
  AIJobUndoRecord,
  BoardObject,
  TokenPayload,
} from '../shared/types.ts';
import type { BoardRoom, YjsRoomManager } from './yjsManager.ts';

const GEMINI_MODEL = 'gemini-helium';

function createGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

export function isAiEnabled(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

export class AIFacilitatorService {
  private readonly jobs = new Map<string, AIJob>();
  private readonly boardJobIds = new Map<string, string[]>();
  private readonly undoRecords = new Map<string, AIJobUndoRecord>();

  constructor(private readonly roomManager: YjsRoomManager) {}

  listJobs(boardId: string): AIJob[] {
    const ids = this.boardJobIds.get(boardId) ?? [];
    return ids
      .map((id) => this.jobs.get(id))
      .filter((j): j is AIJob => Boolean(j))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  getJob(boardId: string, jobId: string): AIJob | null {
    const job = this.jobs.get(jobId);
    if (!job || job.boardId !== boardId) return null;
    return job;
  }

  enqueueJob(
    room: BoardRoom,
    type: AIJobType,
    actor: TokenPayload,
    options?: { prompt?: string },
  ): AIJob {
    const now = Date.now();
    const labelMap: Record<AIJobType, string> = {
      cluster: 'AI Affinity Clustering',
      diagram: 'AI Diagram Generation',
      summary: 'AI Board Summary',
    };

    const job: AIJob = {
      id: `ai_${crypto.randomUUID()}`,
      boardId: room.boardId,
      type,
      status: 'queued',
      label: labelMap[type],
      prompt: options?.prompt,
      createdBy: actor.sub,
      createdByName: actor.name,
      createdAt: now,
      updatedAt: now,
      canUndo: false,
      undone: false,
    };

    this.jobs.set(job.id, job);
    const list = this.boardJobIds.get(room.boardId) ?? [];
    list.push(job.id);
    this.boardJobIds.set(room.boardId, list);

    this.emitProgress(room, job);

    // Run asynchronously so route responds immediately with 202
    setImmediate(() => {
      this.executeJob(room, job, actor).catch((err) => {
        this.failJob(room, job, err instanceof Error ? err.message : 'Unexpected AI error');
      });
    });

    return job;
  }

  private setStatus(room: BoardRoom, job: AIJob, status: AIJobStatus): void {
    job.status = status;
    job.updatedAt = Date.now();
    this.emitProgress(room, job);
  }

  private emitProgress(room: BoardRoom, job: AIJob): void {
    room.broadcastControl({
      type: 'ai:progress',
      job: { ...job },
    });
  }

  private failJob(room: BoardRoom, job: AIJob, message: string): void {
    job.status = 'error';
    job.error = message;
    job.updatedAt = Date.now();
    this.emitProgress(room, job);
  }

  private async executeJob(room: BoardRoom, job: AIJob, actor: TokenPayload): Promise<void> {
    const ai = createGeminiClient();
    if (!ai) {
      this.failJob(
        room,
        job,
        'GEMINI_API_KEY is not configured on the server. AI Facilitator is disabled.',
      );
      return;
    }

    this.setStatus(room, job, 'analyzing');
    const objects = this.roomManager.getObjects(room);

    if (job.type === 'cluster') {
      await this.runClusterJob(ai, room, job, objects, actor);
      return;
    }
    if (job.type === 'diagram') {
      await this.runDiagramJob(ai, room, job, objects, actor);
      return;
    }
    await this.runSummaryJob(ai, room, job, objects);
  }

  private async runClusterJob(
    ai: GoogleGenAI,
    room: BoardRoom,
    job: AIJob,
    objects: BoardObject[],
    actor: TokenPayload,
  ): Promise<void> {
    const candidates = objects.filter((o) => o.type === 'sticky' || o.type === 'text');
    if (candidates.length === 0) {
      this.failJob(room, job, 'No sticky notes or text items found to cluster.');
      return;
    }

    this.setStatus(room, job, 'generating');
    const brief = candidates.map((o) => ({
      id: o.id,
      text: (o.text ?? o.title ?? '').slice(0, 300),
    }));

    const interaction = await ai.interactions.create({
      model: GEMINI_MODEL,
      system_instruction:
        'Group the provided whiteboard notes into 2 to 5 concise thematic clusters. Assign every note ID to exactly one cluster.',
      input: `Cluster these whiteboard notes:\n${JSON.stringify(brief)}`,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            clusters: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  objectIds: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                },
                required: ['title', 'objectIds'],
              },
            },
          },
          required: ['clusters'],
        },
      },
    });

    const raw = interaction.output_text?.trim();
    if (!raw) {
      this.failJob(room, job, 'Gemini returned an empty clustering response.');
      return;
    }

    const parsed = JSON.parse(raw) as {
      clusters?: Array<{ title: string; objectIds: string[] }>;
    };
    const validIds = new Set(candidates.map((c) => c.id));
    const clusters = (parsed.clusters ?? [])
      .map((c) => ({
        title: String(c.title || 'Cluster').slice(0, 80),
        objectIds: (Array.isArray(c.objectIds) ? c.objectIds : []).filter((id) =>
          validIds.has(id),
        ),
      }))
      .filter((c) => c.objectIds.length > 0);

    if (clusters.length === 0) {
      this.failJob(room, job, 'No valid clusters were returned.');
      return;
    }

    this.setStatus(room, job, 'applying');

    const byId = new Map(candidates.map((c) => [c.id, c]));
    const previousObjects: Array<{ id: string; data: BoardObject }> = [];
    const createdObjectIds: string[] = [];
    const movedObjectIds: string[] = [];
    const clusterResults: Array<{ title: string; objectIds: string[]; frameId?: string }> = [];

    const frameColors = [
      { fill: '#eff6ff', stroke: '#3b82f6' },
      { fill: '#ecfdf5', stroke: '#10b981' },
      { fill: '#fffbeb', stroke: '#f59e0b' },
      { fill: '#f5f3ff', stroke: '#8b5cf6' },
      { fill: '#fff1f2', stroke: '#f43f5e' },
    ];

    const startX = 100;
    const startY = 120;
    const gap = 40;
    const now = Date.now();

    room.doc.transact(() => {
      const map = room.getObjectsMap();

      clusters.forEach((cluster, idx) => {
        const frameId = `obj_${crypto.randomUUID()}`;
        const palette = frameColors[idx % frameColors.length];
        const colX = startX + idx * (300 + gap);
        const frameHeight = Math.max(260, 90 + cluster.objectIds.length * 130);

        const frameObj: BoardObject = {
          id: frameId,
          type: 'frame',
          title: cluster.title,
          x: colX,
          y: startY,
          width: 300,
          height: frameHeight,
          fill: palette.fill,
          stroke: palette.stroke,
          strokeWidth: 2,
          zIndex: 0,
          aiJobId: job.id,
          createdBy: actor.sub,
          updatedBy: actor.sub,
          createdAt: now,
          updatedAt: now,
        };

        const yFrame = new Y.Map<unknown>();
        for (const [k, v] of Object.entries(frameObj)) {
          if (v !== undefined) yFrame.set(k, v);
        }
        map.set(frameId, yFrame);
        createdObjectIds.push(frameId);

        cluster.objectIds.forEach((objId, itemIdx) => {
          const prev = byId.get(objId);
          const yObj = map.get(objId);
          if (!prev || !yObj) return;

          previousObjects.push({ id: objId, data: { ...prev } });
          yObj.set('x', colX + 30);
          yObj.set('y', startY + 60 + itemIdx * 130);
          yObj.set('parentId', frameId);
          yObj.set('updatedBy', actor.sub);
          yObj.set('updatedAt', now);
          movedObjectIds.push(objId);
        });

        clusterResults.push({
          title: cluster.title,
          objectIds: cluster.objectIds,
          frameId,
        });
      });
    }, 'ai');

    this.undoRecords.set(job.id, {
      jobId: job.id,
      createdObjectIds,
      previousObjects,
    });

    job.result = {
      clusters: clusterResults,
      createdObjectIds,
      movedObjectIds,
    };
    job.canUndo = true;
    this.setStatus(room, job, 'done');
    room.broadcastControl({
      type: 'ai:updated',
      jobId: job.id,
      label: `Clustered ${movedObjectIds.length} items into ${clusterResults.length} groups`,
    });
  }

  private async runDiagramJob(
    ai: GoogleGenAI,
    room: BoardRoom,
    job: AIJob,
    objects: BoardObject[],
    actor: TokenPayload,
  ): Promise<void> {
    const promptText = job.prompt?.trim() || 'Create a clear system workflow diagram based on the board notes.';
    const contextNotes = objects
      .filter((o) => o.text || o.title)
      .slice(0, 40)
      .map((o) => o.text ?? o.title)
      .join('; ');

    this.setStatus(room, job, 'generating');

    const interaction = await ai.interactions.create({
      model: GEMINI_MODEL,
      system_instruction:
        'Generate a clean flowchart diagram with 3 to 7 concise nodes and directed edges connecting them.',
      input: `Request: ${promptText}\nBoard context: ${contextNotes || 'Empty board'}`,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            nodes: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  key: { type: 'string' },
                  label: { type: 'string' },
                  shape: { type: 'string', enum: ['rect', 'ellipse'] },
                },
                required: ['key', 'label', 'shape'],
              },
            },
            edges: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  from: { type: 'string' },
                  to: { type: 'string' },
                  label: { type: 'string' },
                },
                required: ['from', 'to'],
              },
            },
          },
          required: ['nodes', 'edges'],
        },
      },
    });

    const raw = interaction.output_text?.trim();
    if (!raw) {
      this.failJob(room, job, 'Gemini returned an empty diagram response.');
      return;
    }

    const parsed = JSON.parse(raw) as {
      nodes?: Array<{ key: string; label: string; shape: 'rect' | 'ellipse' }>;
      edges?: Array<{ from: string; to: string; label?: string }>;
    };

    const nodes = (parsed.nodes ?? []).slice(0, 10);
    if (nodes.length === 0) {
      this.failJob(room, job, 'No diagram nodes were generated.');
      return;
    }

    this.setStatus(room, job, 'applying');

    const keyToId = new Map<string, string>();
    const createdObjectIds: string[] = [];
    const now = Date.now();
    const baseY = 260;

    room.doc.transact(() => {
      const map = room.getObjectsMap();

      nodes.forEach((node, idx) => {
        const objId = `obj_${crypto.randomUUID()}`;
        keyToId.set(node.key, objId);
        const obj: BoardObject = {
          id: objId,
          type: node.shape === 'ellipse' ? 'ellipse' : 'rect',
          x: 120 + idx * 250,
          y: baseY,
          width: 180,
          height: 84,
          text: String(node.label).slice(0, 80),
          fill: node.shape === 'ellipse' ? '#dcfce7' : '#dbeafe',
          stroke: node.shape === 'ellipse' ? '#16a34a' : '#2563eb',
          strokeWidth: 2,
          zIndex: 1,
          aiJobId: job.id,
          createdBy: actor.sub,
          updatedBy: actor.sub,
          createdAt: now,
          updatedAt: now,
        };
        const yObj = new Y.Map<unknown>();
        for (const [k, v] of Object.entries(obj)) {
          if (v !== undefined) yObj.set(k, v);
        }
        map.set(objId, yObj);
        createdObjectIds.push(objId);
      });

      for (const edge of parsed.edges ?? []) {
        const fromId = keyToId.get(edge.from);
        const toId = keyToId.get(edge.to);
        if (!fromId || !toId) continue;
        const connId = `obj_${crypto.randomUUID()}`;
        const conn: BoardObject = {
          id: connId,
          type: 'connector',
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          fromId,
          toId,
          fromSide: 'right',
          toSide: 'left',
          text: edge.label ? String(edge.label).slice(0, 40) : undefined,
          stroke: '#334155',
          strokeWidth: 2,
          zIndex: 2,
          aiJobId: job.id,
          createdBy: actor.sub,
          updatedBy: actor.sub,
          createdAt: now,
          updatedAt: now,
        };
        const yConn = new Y.Map<unknown>();
        for (const [k, v] of Object.entries(conn)) {
          if (v !== undefined) yConn.set(k, v);
        }
        map.set(connId, yConn);
        createdObjectIds.push(connId);
      }
    }, 'ai');

    this.undoRecords.set(job.id, {
      jobId: job.id,
      createdObjectIds,
      previousObjects: [],
    });

    job.result = { createdObjectIds };
    job.canUndo = true;
    this.setStatus(room, job, 'done');
    room.broadcastControl({
      type: 'ai:updated',
      jobId: job.id,
      label: `Generated diagram (${nodes.length} nodes)`,
    });
  }

  private async runSummaryJob(
    ai: GoogleGenAI,
    room: BoardRoom,
    job: AIJob,
    objects: BoardObject[],
  ): Promise<void> {
    this.setStatus(room, job, 'generating');

    const lines = objects
      .filter((o) => o.text || o.title)
      .slice(0, 100)
      .map((o) => `[${o.type}] ${o.title ? `${o.title}: ` : ''}${o.text ?? ''}`.trim());

    const inputText =
      lines.length > 0
        ? `Summarize the key themes, decisions, and next steps from this collaborative whiteboard:\n\n${lines.join('\n')}`
        : 'The whiteboard currently has no text objects. Provide a brief one-sentence note saying the board is empty and ready for ideas.';

    const interaction = await ai.interactions.create({
      model: GEMINI_MODEL,
      system_instruction:
        'Produce a crisp, well-structured summary (3–6 short bullet points) highlighting themes and action items.',
      input: inputText,
      store: false,
    });

    const summaryText = interaction.output_text?.trim();
    if (!summaryText) {
      this.failJob(room, job, 'Gemini returned an empty summary response.');
      return;
    }

    job.result = { summaryText };
    this.setStatus(room, job, 'done');
  }

  dropSummaryCard(room: BoardRoom, jobId: string, actor: TokenPayload): BoardObject | null {
    const job = this.getJob(room.boardId, jobId);
    if (!job || job.type !== 'summary' || !job.result?.summaryText) {
      return null;
    }

    const card = this.roomManager.createObject(
      room,
      {
        type: 'sticky',
        x: 140,
        y: 140,
        width: 340,
        height: 220,
        title: 'AI Summary',
        text: job.result.summaryText,
        color: '#fef08a',
        fill: '#fef08a',
        aiJobId: job.id,
      },
      actor.sub,
    );

    job.result.droppedObjectId = card.id;
    job.canUndo = true;
    job.updatedAt = Date.now();

    this.undoRecords.set(job.id, {
      jobId: job.id,
      createdObjectIds: [card.id],
      previousObjects: [],
    });

    room.broadcastControl({
      type: 'ai:updated',
      jobId: job.id,
      label: 'Dropped AI summary card onto board',
    });

    return card;
  }

  undoJob(room: BoardRoom, jobId: string): AIJob | null {
    const job = this.getJob(room.boardId, jobId);
    if (!job || !job.canUndo || job.undone) return null;
    const undo = this.undoRecords.get(jobId);
    if (!undo) return null;

    room.doc.transact(() => {
      const map = room.getObjectsMap();
      for (const id of undo.createdObjectIds) {
        map.delete(id);
      }
      for (const prev of undo.previousObjects) {
        const yObj = new Y.Map<unknown>();
        for (const [k, v] of Object.entries(prev.data)) {
          if (v !== undefined) yObj.set(k, v);
        }
        map.set(prev.id, yObj);
      }
    }, 'ai-undo');

    job.undone = true;
    job.canUndo = false;
    job.updatedAt = Date.now();

    room.broadcastControl({
      type: 'ai:undone',
      jobId: job.id,
    });

    return job;
  }
}
