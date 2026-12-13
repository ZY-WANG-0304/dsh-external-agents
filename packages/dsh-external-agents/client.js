// The bundle mounts this client only until the next profile start.
window.__ModuleLoader__.load({
  id: 'dsh-external-agents',
  factory() {
    return {
      inject: ['locale', 'contextMenus'],
      apply(ctx) {
        const namespace = 'externalAgentsRestart';
        ctx.effect(() => ctx.locale.register(namespace, {
          zh: { installed: 'External Agents 已安装，重启 DSH 后生效。' },
          en: { installed: 'External Agents installed. Restart DSH to activate.' },
        }));
        ctx.contextMenus.notify(ctx.locale.bind(namespace)('installed'), true);
      },
    };
  },
});
