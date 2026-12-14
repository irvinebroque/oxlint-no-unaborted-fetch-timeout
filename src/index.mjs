import { propertyName } from './ast.mjs';
import { callable, find, owner, qualifyingRule, same, typed } from './flow.mjs';
import { globalName, origin } from './value-origin.mjs';

function fetchCall(source, call) {
  if (call?.type !== 'CallExpression') {
    return false;
  }
  const callee = origin(source, call.callee);
  return (
    globalName(source, callee) === 'fetch' ||
    (propertyName(callee) === 'fetch' &&
      ['globalThis', 'self', 'window'].includes(globalName(source, origin(source, callee.object))))
  );
}

function timerTask(source, entry) {
  if (entry.type !== 'NewExpression' || globalName(source, entry.callee) !== 'Promise') {
    return;
  }
  const fn = callable(source, entry.arguments[0]);
  if (!fn) {
    return;
  }
  return find(fn.body, (n) => {
    if (n.type !== 'CallExpression' || globalName(source, n.callee) !== 'setTimeout') {
      return false;
    }
    const handler = callable(source, n.arguments[0]);
    return fn.params
      .slice(0, 2)
      .some(
        (p) =>
          same(source, p, n.arguments[0]) ||
          find(
            handler?.body,
            (call) => call.type === 'CallExpression' && same(source, call.callee, p),
          ),
      );
  });
}

function directDeadline(source, entry) {
  const executor = callable(source, entry.arguments[0]);
  if (!executor || executor.async || executor.generator) {
    return false;
  }
  const task =
    executor.body.type === 'BlockStatement' ? executor.body.body[0]?.expression : executor.body;
  if (task?.type !== 'CallExpression' || globalName(source, task.callee) !== 'setTimeout') {
    return false;
  }
  const delay = origin(source, task.arguments[1]);
  if (!Number.isFinite(delay?.value) || delay.value < 0) {
    return false;
  }
  const callback = callable(source, task.arguments[0]);
  const expression =
    callback?.body.type === 'BlockStatement' ? callback.body.body[0]?.expression : callback?.body;
  return executor.params
    .slice(0, 2)
    .some(
      (p) =>
        same(source, p, task.arguments[0]) ||
        (expression?.type === 'CallExpression' && same(source, expression.callee, p)),
    );
}

function passiveSignal(source, signal, scope) {
  const value = origin(source, signal);
  if (
    !value ||
    (value.type === 'Literal' && value.value === null) ||
    globalName(source, value) === 'undefined'
  ) {
    return true;
  }
  if (propertyName(value) !== 'signal') {
    return false;
  }
  const controller = origin(source, value.object);
  if (
    controller.type !== 'NewExpression' ||
    globalName(source, controller.callee) !== 'AbortController' ||
    owner(controller) !== scope
  ) {
    return false;
  }
  return !find(
    scope.body,
    (n) =>
      n.type === 'CallExpression' &&
      propertyName(n.callee) === 'abort' &&
      same(source, n.callee.object, controller),
    true,
  );
}

export const rule = qualifyingRule(
  /race|\\u/u,
  (source, report) => ({
    CallExpression(node) {
      if (
        propertyName(node.callee) !== 'race' ||
        globalName(source, origin(source, node.callee.object)) !== 'Promise'
      ) {
        return;
      }
      const list = origin(source, node.arguments[0]);
      if (list?.type !== 'ArrayExpression') {
        return;
      }
      const entries = list.elements.filter(Boolean).map((e) => origin(source, e));
      const timer = entries.find((e) => timerTask(source, e));
      if (!timer) {
        return;
      }
      for (const entry of entries) {
        if (!fetchCall(source, entry) || entry.parent !== list) {
          continue;
        }
        const init = origin(source, entry.arguments[1]);
        if (
          init &&
          (init.type !== 'ObjectExpression' ||
            init.properties.some((p) => p.type === 'SpreadElement' || p.computed))
        ) {
          continue;
        }
        const input = origin(source, entry.arguments[0]);
        if (
          !input ||
          typed(source, input, ['Request']) ||
          (input.type === 'NewExpression' && globalName(source, input.callee) !== 'URL')
        ) {
          continue;
        }
        const signal = init?.properties.findLast((p) => propertyName(p) === 'signal')?.value;
        if (!passiveSignal(source, signal, owner(entry))) {
          continue;
        }
        const owned =
          (typeof input.value === 'string' && /^https?:/iu.test(input.value)) ||
          (input.type === 'TemplateLiteral' && /^https?:/iu.test(input.quasis[0].value.raw));
        const plain = !init && entry.arguments.length === 1;
        report(
          entry,
          'The timer settles the race while fetch can keep running. Pass a deadline signal to fetch and cancel outstanding timers.',
          owned &&
            plain &&
            timer.parent === list &&
            entries.length === 2 &&
            list.elements.length === 2 &&
            directDeadline(source, timer),
        );
      }
    },
  }),
  /setTimeout|\\u/u,
  {
    description:
      'Disallow racing a setTimeout promise against fetch() without an active AbortSignal to cancel the underlying request.',
    url: 'https://github.com/irvinebroque/oxlint-no-unaborted-fetch-timeout',
  },
);

export default {
  meta: { name: 'oxlint-no-unaborted-fetch-timeout' },
  rules: { 'no-unaborted-fetch-timeout': rule },
};
