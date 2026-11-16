// crash.mjs — preloaded into cli/child.mjs by a test: an exception nothing catches, once the command is running.
setTimeout(() => {
  throw new Error('thrown by tests/helpers/crash.mjs');
}, 5);
