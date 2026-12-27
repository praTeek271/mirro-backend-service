export const CLUSTER_RESPONSE_FORMAT = {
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
            objectIds: { type: 'array', items: { type: 'string' } },
          },
          required: ['title', 'objectIds'],
        },
      },
    },
    required: ['clusters'],
  },
} as const;

export const DIAGRAM_RESPONSE_FORMAT = {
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
} as const;
