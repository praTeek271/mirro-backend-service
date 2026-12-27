export const AI_PROMPTS = {
  cluster: {
    system:
      'Group the provided whiteboard notes into 2 to 5 concise thematic clusters. Assign every note ID to exactly one cluster.',
    input: (notesJson: string) => `Cluster these whiteboard notes:\n${notesJson}`,
  },
  diagram: {
    system:
      'Generate a clean flowchart diagram with 3 to 7 concise nodes and directed edges connecting them.',
    defaultRequest: 'Create a clear system workflow diagram based on the board notes.',
    input: (request: string, boardContext: string) =>
      `Request: ${request}\nBoard context: ${boardContext || 'Empty board'}`,
  },
  summary: {
    system:
      'Produce a crisp, well-structured summary (3–6 short bullet points) highlighting themes and action items.',
    inputWithBoard: (lines: string) =>
      `Summarize the key themes, decisions, and next steps from this collaborative whiteboard:\n\n${lines}`,
    inputEmpty:
      'The whiteboard currently has no text objects. Provide a brief one-sentence note saying the board is empty and ready for ideas.',
  },
} as const;
