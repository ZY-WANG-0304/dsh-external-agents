export const inject = ['externalAgents'];

export const driver = {
  contractVersion: 1,
  id: 'text-only',
  provider: { id: 'independent-text', displayName: 'Text only' },
  startTurn(input, sink) {
    sink.emit({ type: 'text_delta', text: `Received: ${input.prompt}` });
    return { done: Promise.resolve() };
  },
};

export function apply(ctx) {
  ctx.externalAgents.registerDriver(driver);
}
