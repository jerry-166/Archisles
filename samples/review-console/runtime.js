const api = window.pluginRuntime;

api.start(async (command) => {
  throw new Error('审核台没有后台命令：' + command);
});