import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { test } from "node:test";
import dbus from "@homebridge/dbus-native";

// The bus lifecycle needs no Electron runtime, window, or live session bus.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const app={}, Menu={}, MenuItem={}, nativeImage={}, net={}, session={};",
      };
    }
    return next(specifier, context);
  },
});
const { Dbus } = await import("../src/dbus.mjs");
hook.deregister();

test("absent/refused/disconnected D-Bus is disabled before badge work and disposed once", (t) => {
  const original = dbus.sessionBus;
  t.after(() => {
    dbus.sessionBus = original;
  });
  dbus.sessionBus = () => {
    throw new Error("No bus address");
  };
  const absent = new Dbus({});
  absent.setBadgeCount(1);
  absent.end();
  assert.equal(absent.sessionBus, null);

  for (const failure of ["error", "end", "close", "refused", "request", "send", "shutdown"]) {
    const connection = new EventEmitter();
    let ends = 0,
      sends = 0,
      exported = 0;
    let reply;
    connection.end = () => {
      ends++;
      connection.emit("end");
    };
    const counts = [];
    connection.message = ({ body }) => {
      sends++;
      counts.push(body[1][0][1][1]);
      if (failure === "send") throw new Error("Disconnected");
    };
    const bus = {
      connection,
      requestName(_name, _flags, callback) {
        assert.ok(connection.listenerCount("error") > 0);
        assert.ok(connection.listenerCount("end") > 0);
        reply = callback;
        if (failure === "request") throw new Error("Refused");
      },
      exportInterface() {
        exported++;
      },
    };
    dbus.sessionBus = () => bus;
    const integration = new Dbus({});
    integration.setBadgeCount(5);
    assert.equal(sends, 0, "Not ready until requestName succeeds");
    if (["error", "end", "close"].includes(failure)) connection.emit(failure, new Error("Transport"));
    else if (failure === "refused") reply(null, 3);
    else if (failure !== "request") {
      reply(null, 1);
      assert.deepEqual(counts, [5], "readiness publishes the count observed before registration");
      integration.setBadgeCount(0);
      assert.equal(sends, failure === "send" ? 1 : 2);
      assert.equal(exported, 1);
      if (failure === "shutdown") integration.end();
    }
    const before = sends;
    integration.setBadgeCount(9);
    assert.equal(sends, before);
    reply?.(null, 1); // Late success must not re-enable a failed integration.
    integration.end();
    integration.end();
    connection.emit("error", new Error("Late transport error"));
    assert.equal(integration.sessionBus, null);
    assert.equal(ends, 1);
  }
});
