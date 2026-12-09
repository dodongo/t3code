export const VERTEX_ERROR =
  'agent executor error: generating and executing: Error 500, Message: {"error":{"message":"litellm.InternalServerError: Vertex_aiException InternalServerError - {\\n  \\"error\\": {\\n    \\"code\\": 500,\\n    \\"message\\": \\"Internal error encountered.\\",\\n    \\"status\\": \\"INTERNAL\\"\\n  }\\n}\\n. Received Model Group=gemini-4-neon\\nAvailable Model Group Fallbacks=None","type":"internal_server_error","param":null,"code":"500"}}, Status: 500 Internal Server Error, Details: []';

export const VERTEX_ERROR_STEP = Buffer.concat([
  Buffer.from([0x0a, 0x28]),
  Buffer.from("Agent execution terminated due to error."),
  Buffer.from([0x12, 0xd5, 0x03]),
  Buffer.from(VERTEX_ERROR),
]);

export const VERTEX_ERROR_MESSAGE = VERTEX_ERROR.slice(
  VERTEX_ERROR.indexOf("Message: ") + "Message: ".length,
  VERTEX_ERROR.indexOf(", Status: "),
);
