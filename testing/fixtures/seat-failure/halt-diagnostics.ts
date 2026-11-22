const scopes = Array.from({ length: 165 }, (_, index) => `projects/team-${index}/read`);

export const haltDiagnostics = [
  { id: 'short', words: 'HTTP 401 Unauthorized. Sign in again.' },
  {
    id: 'long',
    words: `HTTP 401 Unauthorized. Requested scopes: ${scopes.slice(0, 20).join(', ')}. Sign in again.`,
  },
  {
    id: '20-lines',
    words: ['\t', '', 'HTTP 401 Unauthorized.', ...scopes.slice(0, 16), 'Sign in again.'].join(
      '\n',
    ),
  },
  {
    id: '165-lines',
    words: [
      `HTTP 401 Unauthorized. Requested scopes: ${scopes.slice(0, 10).join(', ')}.`,
      ...scopes.slice(0, 163),
      'Sign in again.',
    ].join('\n'),
  },
];
