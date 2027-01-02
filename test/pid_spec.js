/**
 * Tests for the PID node.
 *
 * Run with: npm test
 *
 * The node is loaded into a Node-RED runtime by node-red-node-test-helper and
 * wired to a "helper" node, which captures the messages the PID node sends.
 */
'use strict';

const should = require('should');
const helper = require('node-red-node-test-helper');
const pidNode = require('../pid.js');

helper.init(require.resolve('node-red'));

// pid.js timestamps each sample with Date.now() and discards a sample that
// arrives with a delta_t of zero, so two messages sent in the same millisecond
// would not both be processed. The tests therefore replace the clock with one
// that moves only when advance() is called.
const realNow = Date.now;
const START = Date.parse('2024-01-01T00:00:00Z');
let now = START;

function advance(seconds) {
  now += seconds * 1000;
}

const defaults = {
  setpoint: 20,
  auto: 1,
  pb: '6',
  ti: '5000',
  td: '0',
  smooth_factor: '2',
  max_interval: '600',
  manual_op: 0,
  integral_default: '0.5'
};

// Load the PID node with the given config overrides, wired to a helper node.
// Returns a handle used by sample() and setParam() below.
async function loadLoop(overrides) {
  // No property value here may equal a node id. A flow given to the helper has
  // no x/y coordinates, so the runtime treats its nodes as config nodes, and it
  // resolves config dependencies by matching property values against node ids.
  // A node carrying name: 'loop' alongside id: 'loop' would reference itself and
  // the flow would fail to start with a circular dependency error.
  const flow = [
    Object.assign({ id: 'loop', type: 'PID', wires: [['out']] },
                  defaults, overrides),
    { id: 'out', type: 'helper' }
  ];
  await helper.load(pidNode, flow);

  const loop = { pid: helper.getNode('loop'), queue: [], waiting: null };
  // Registered once for the lifetime of the flow. Node-RED holds a single input
  // callback per node rather than a list of listeners, so re-registering this
  // for each message would not be reliable.
  helper.getNode('out').on('input', function (msg) {
    if (loop.waiting) {
      const resolve = loop.waiting;
      loop.waiting = null;
      resolve(msg);
    } else {
      loop.queue.push(msg);
    }
  });

  now = START;
  Date.now = function () { return now; };
  return loop;
}

// Send a process value, resolving with the message the node sends in response.
function sample(loop, value, extra) {
  const sent = new Promise(function (resolve, reject) {
    const timer = setTimeout(function () {
      reject(new Error('the node sent no message'));
    }, 1000);
    loop.waiting = function (msg) {
      clearTimeout(timer);
      resolve(msg);
    };
  });
  loop.pid.receive(Object.assign({ payload: value }, extra));
  return sent;
}

// Send a parameter message. None of the parameters used here produce output.
function setParam(loop, topic, value) {
  loop.pid.receive({ topic: topic, payload: value });
  return new Promise(function (resolve) {
    setImmediate(resolve);
  }).then(function () {
    loop.queue.should.be.empty();
  });
}

describe('PID node', function () {

  // The runtime is started once for the file; each test unloads its own flow.
  before(function (done) {
    helper.startServer(done);
  });

  after(function (done) {
    helper.stopServer(done);
  });

  afterEach(function () {
    Date.now = realNow;
    return helper.unload();
  });

  it('gives half power when the process value is at the setpoint', async function () {
    const loop = await loadLoop();
    const out = await sample(loop, 20);
    out.payload.should.equal(0.5);
  });

  it('raises the power when the process value is below the setpoint', async function () {
    const loop = await loadLoop();
    const atSetpoint = await sample(loop, 20);
    advance(15);
    const below = await sample(loop, 18);
    below.payload.should.be.above(atSetpoint.payload);
  });

  it('starts at the power given by integral_default', async function () {
    const loop = await loadLoop({ integral_default: '0.25' });
    const out = await sample(loop, 20);
    out.payload.should.equal(0.25);
  });

  describe('setting the integral', function () {

    it('accepts a msg.topic of "integral"', async function () {
      const loop = await loadLoop();
      await sample(loop, 20);
      await setParam(loop, 'integral', 2);
      advance(15);
      const out = await sample(loop, 20);
      out.integral.should.equal(2);
    });

    it('accepts msg.integral alongside a process value', async function () {
      const loop = await loadLoop();
      await sample(loop, 20);
      advance(15);
      const out = await sample(loop, 20, { integral: -1.5 });
      out.integral.should.equal(-1.5);
    });

    it('clamps the value to plus or minus half the proportional band', async function () {
      const loop = await loadLoop();
      await sample(loop, 20);

      await setParam(loop, 'integral', 99);
      advance(15);
      (await sample(loop, 20)).integral.should.equal(3);

      await setParam(loop, 'integral', -99);
      advance(15);
      (await sample(loop, 20)).integral.should.equal(-3);
    });

    it('ignores a value that is not a number', async function () {
      const loop = await loadLoop();
      await sample(loop, 20);
      await setParam(loop, 'integral', 'not a number');
      advance(15);
      const out = await sample(loop, 20);
      out.integral.should.equal(0);
    });

    it('replaces integral_default when set before the first process value', async function () {
      const loop = await loadLoop({ integral_default: '0.5' });
      await setParam(loop, 'integral', -2);
      advance(15);
      const out = await sample(loop, 20);
      out.integral.should.equal(-2);
      out.payload.should.be.approximately(0.8333, 0.001);
    });

    it('leaves integral_default in place when no integral is supplied', async function () {
      const loop = await loadLoop({ integral_default: '0.5' });
      const out = await sample(loop, 20);
      out.integral.should.equal(0);
    });

    it('accepts the integral it reported earlier, unchanged', async function () {
      const first = await loadLoop();
      await sample(first, 19);
      let reported;
      for (let i = 0; i < 40; i++) {
        advance(15);
        reported = (await sample(first, 19)).integral;
      }
      reported.should.not.equal(0);

      // A fresh node given that value reports it back on its first sample.
      await helper.unload();
      const second = await loadLoop();
      await setParam(second, 'integral', reported);
      advance(15);
      const out = await sample(second, 19);
      out.integral.should.be.approximately(reported, 0.001);
    });
  });

  describe('a process value that is not a number', function () {

    // manual_op is 0.2 so that the fallback output can be told apart from
    // the 0 or 1 that the control loop would give.
    const badValues = [null, '', '   ', false, true, []];

    badValues.forEach(function (value) {
      it('gives manual_op for ' + JSON.stringify(value), async function () {
        const loop = await loadLoop({ manual_op: 0.2 });
        const out = await sample(loop, value);
        out.payload.should.equal(0.2);
      });
    });

    it('still accepts a numeric string', async function () {
      const loop = await loadLoop();
      const out = await sample(loop, '20');
      out.payload.should.equal(0.5);
    });
  });

  describe('recovering from a tuning value that is not a number', function () {

    // 6 and 60 are only known good values to send after the bad one.
    const params = [
      { topic: 't_integral', good: 600, running: true },
      { topic: 't_derivative', good: 60, running: true },
      // prop_band does its damage if it is bad when the loop initialises
      { topic: 'prop_band', good: 6, running: false }
    ];

    params.forEach(function (param) {
      it('resumes control after a bad ' + param.topic, async function () {
        const loop = await loadLoop({ manual_op: 0.2, smooth_factor: 3 });
        if (param.running) {
          await sample(loop, 20);
          advance(15);
        }
        await setParam(loop, param.topic, 'not a number');
        await sample(loop, 20);
        await setParam(loop, param.topic, param.good);
        advance(15);
        const out = await sample(loop, 20);
        out.payload.should.be.approximately(0.5, 0.001);
      });
    });
  });

  describe('checking values passed in messages', function () {

    const numeric = ['setpoint', 'prop_band', 't_integral', 't_derivative', 'smooth_factor',
      'max_interval', 'manual_op', 'disabled_op', 'integral_default', 'integral'];
    const badNumbers = ['abc', '', '  ', null, undefined, true, false, [], {}, NaN, Infinity];
    const badBooleans = ['abc', '', 'on', 'TRUE', null, undefined, 2, -1, [], {}, NaN];

    // A loop that has taken one sample, with its warnings recorded.
    async function runningLoop() {
      const loop = await loadLoop();
      loop.warnings = [];
      loop.pid.warn = function (text) { loop.warnings.push(text); };
      await sample(loop, 20);
      advance(15);
      return loop;
    }

    // Send a parameter either as msg.topic or as msg.<name>.
    async function send(loop, form, name, value) {
      if (form === 'topic') {
        await setParam(loop, name, value);
      } else {
        await sample(loop, 20, { [name]: value });
      }
    }

    ['topic', 'property'].forEach(function (form) {
      numeric.concat('auto', 'enable').forEach(function (name) {
        it('ignores and warns about a bad ' + name + ' sent as a ' + form, async function () {
          const isMode = name === 'auto' || name === 'enable';
          const bad = isMode ? badBooleans : badNumbers;
          for (const value of bad) {
            const loop = await runningLoop();
            const property = isMode ? 'auto' : name === 'disabled_op' ? 'manual_op' : name;
            const before = loop.pid[property];
            await send(loop, form, name, value);
            Object.is(loop.pid[property], before).should.be.true(String(value));
            loop.warnings.should.eql(['Invalid ' + name + ' value passed in. Value ignored']);
            await helper.unload();
          }
        });
      });

      numeric.forEach(function (name) {
        it('accepts a number or numeric string for ' + name + ' sent as a ' + form, async function () {
          const property = name === 'disabled_op' ? 'manual_op' : name;
          const good = property === 'manual_op' ? 1 : 2;
          for (const value of [good, String(good)]) {
            const loop = await runningLoop();
            await send(loop, form, name, value);
            loop.pid[property].should.equal(good);
            loop.warnings.should.be.empty();
            await helper.unload();
          }
        });
      });

      ['auto', 'enable'].forEach(function (name) {
      it('accepts every boolean form of ' + name + ' sent as a ' + form, async function () {
        const cases = [[1, 1], [true, 1], ['1', 1], ['true', 1], [0, 0], [false, 0], ['0', 0], ['false', 0]];
        for (const [value, expected] of cases) {
          const loop = await runningLoop();
          // start from the opposite state so that a change can be seen
          loop.pid.auto = 1 - expected;
          if (form === 'topic') {
            // disabling by topic sends a message, enabling does not
            loop.pid.receive({ topic: name, payload: value });
            await new Promise(setImmediate);
          } else {
            await sample(loop, 20, { [name]: value });
          }
          loop.pid.auto.should.equal(expected, String(value));
          loop.warnings.should.be.empty();
          await helper.unload();
        }
      });
      });
    });

    const ranges = {
      prop_band: { valid: [0, 0.1, 100], invalid: [-0.1, -5] },
      t_integral: { valid: [0, 0.1, 100], invalid: [-0.1, -5] },
      t_derivative: { valid: [0, 0.1, 100], invalid: [-0.1, -5] },
      smooth_factor: { valid: [0, 0.1, 100], invalid: [-0.1, -5] },
      max_interval: { valid: [0.1, 100], invalid: [0, -0.1, -5] },
      manual_op: { valid: [0, 0.5, 1], invalid: [-0.1, 1.1, 50] },
      disabled_op: { valid: [0, 0.5, 1], invalid: [-0.1, 1.1, 50] }
    };

    ['topic', 'property'].forEach(function (form) {
      Object.entries(ranges).forEach(function ([name, range]) {
        it('checks the range of ' + name + ' sent as a ' + form, async function () {
          for (const value of range.valid.concat(range.invalid)) {
            const valid = range.valid.includes(value);
            // send as a number and as a string
            for (const sent of [value, String(value)]) {
              const loop = await runningLoop();
              const property = name === 'disabled_op' ? 'manual_op' : name;
              const before = loop.pid[property];
              await send(loop, form, name, sent);
              loop.pid[property].should.equal(valid ? value : before, String(sent));
              loop.warnings.should.eql(valid ? [] : ['Invalid ' + name + ' value passed in. Value ignored']);
              await helper.unload();
            }
          }
        });
      });
    });

    it('warns about a bad process value', async function () {
      const loop = await runningLoop();
      await sample(loop, 'abc');
      loop.warnings.should.eql(['Invalid process value passed in. Output set to manual value']);
    });
  });

  describe('auto and legacy enable configuration', function () {

    const cases = [
      { title: 'auto', config: { auto: 0 }, expected: 0 },
      { title: 'legacy enable', config: { auto: undefined, enable: 0 }, expected: 0 },
      { title: 'auto in preference to enable', config: { auto: 1, enable: 0 }, expected: 1 }
    ];

    cases.forEach(function (test) {
      it('uses ' + test.title, async function () {
        const loop = await loadLoop(test.config);
        loop.pid.auto.should.equal(test.expected);
      });
    });

    it('gives msg.auto precedence over msg.enable', async function () {
      const loop = await loadLoop();
      await sample(loop, 20, { auto: 0, enable: 1 });
      loop.pid.auto.should.equal(0);
    });
  });

  describe('legacy disabled_op configuration', function () {

    it('uses disabled_op when manual_op is not set', async function () {
      const loop = await loadLoop({ manual_op: undefined, disabled_op: 0.3 });
      loop.pid.manual_op.should.equal(0.3);
    });

    it('uses manual_op in preference to disabled_op', async function () {
      const loop = await loadLoop({ manual_op: 0.4, disabled_op: 0.3 });
      loop.pid.manual_op.should.equal(0.4);
    });
  });

  describe('bumpless auto/manual transfer', function () {

    // With setpoint 20 and pb 6 a pv of 20.6 gives an output of 0.4 in auto
    const bumpless = { bumpless: true, manual_op: 0.1 };

    async function output(loop, value, extra) {
      advance(1);
      return (await sample(loop, value, extra)).payload;
    }

    // change mode by topic, only a change to manual produces output
    async function toManual(loop, topic = 'auto') {
      return (await sample(loop, 0, { topic: topic })).payload;
    }

    ['auto', 'enable'].forEach(function (name) {
      it('holds the output on change to manual by topic ' + name, async function () {
        const loop = await loadLoop(bumpless);
        const before = await output(loop, 20.6);
        (await toManual(loop, name)).should.equal(before);
        (await output(loop, 25)).should.equal(before);
      });

      it('holds the output on change to manual by msg.' + name, async function () {
        const loop = await loadLoop(bumpless);
        const before = await output(loop, 20.6);
        (await output(loop, 25, { [name]: false })).should.equal(before);
      });

      it('does not change the output on change to auto by msg.' + name, async function () {
        const loop = await loadLoop(Object.assign({ auto: 0, td: '10' }, bumpless));
        await output(loop, 20.4);
        const out = await output(loop, 20.6, { [name]: true });
        out.should.be.approximately(0.1, 0.001);
      });

      it('does not change the output on change to auto by topic ' + name, async function () {
        const loop = await loadLoop(Object.assign({ auto: 0 }, bumpless));
        await output(loop, 20.6);
        await setParam(loop, name, 1);
        (await output(loop, 20.6)).should.be.approximately(0.1, 0.001);
      });
    });

    [undefined, false].forEach(function (setting) {
      it('is not applied when bumpless is ' + setting, async function () {
        const loop = await loadLoop({ bumpless: setting, manual_op: 0.1 });
        const before = await output(loop, 20.6);
        (await toManual(loop)).should.equal(0.1);
        await setParam(loop, 'auto', 1);
        (await output(loop, 20.6)).should.be.approximately(before, 0.001);
      });
    });

    it('uses a manual_op sent while the output is held', async function () {
      const loop = await loadLoop(bumpless);
      await output(loop, 20.6);
      await toManual(loop);
      await setParam(loop, 'manual_op', 0.7);
      (await output(loop, 20.6)).should.equal(0.7);
      await setParam(loop, 'auto', 1);
      (await output(loop, 20.6)).should.be.approximately(0.7, 0.001);
    });

    it('uses a manual_op sent with the change to manual', async function () {
      const loop = await loadLoop(bumpless);
      await output(loop, 20.6);
      (await output(loop, 20.6, { auto: 0, manual_op: 0.8 })).should.equal(0.8);
    });

    it('uses an integral sent with the change to auto', async function () {
      const loop = await loadLoop(Object.assign({ auto: 0 }, bumpless));
      await output(loop, 20);
      (await output(loop, 20, { auto: 1, integral: 0 })).should.be.approximately(0.5, 0.001);
    });

    it('limits the integral to half the proportional band', async function () {
      const loop = await loadLoop(Object.assign({ auto: 0 }, bumpless));
      await output(loop, 10);
      (await output(loop, 10, { auto: 1 })).should.equal(1);
      loop.pid.integral.should.equal(3);
    });

    it('uses manual_op if there has been no output yet', async function () {
      const loop = await loadLoop(bumpless);
      (await toManual(loop)).should.equal(0.1);
    });
  });

  describe('checking the configuration at startup', function () {

    function errors() {
      return helper.log().args.map((args) => args[0])
        .filter((event) => event.type === 'PID' && event.level === helper._log.ERROR)
        .map((event) => event.msg);
    }

    const cases = [
      ['setpoint', 'abc', 'Setpoint'],
      ['setpoint', '${SP}', 'Setpoint'],
      ['pb', -1, 'Proportional Band'],
      ['ti', '', 'Integral Time'],
      ['td', -1, 'Derivative Time'],
      ['integral_default', 1.1, 'Initial Integral'],
      ['smooth_factor', -1, 'Derivative Smooth Factor'],
      ['max_interval', 0, 'Max Sample Interval'],
      ['manual_op', 2, 'Manual Output Power'],
      ['auto', 2, 'Mode']
    ];

    cases.forEach(function ([name, value, label]) {
      it('does not run when ' + name + ' is ' + JSON.stringify(value), async function () {
        const loop = await loadLoop({ [name]: value });
        errors().should.eql(['Invalid configuration: ' + label]);
        loop.pid.listenerCount('input').should.equal(0);
      });
    });

    it('checks the legacy names', async function () {
      await loadLoop({ auto: undefined, enable: 'x', manual_op: undefined, disabled_op: 2 });
      errors().should.eql(['Invalid configuration: Manual Output Power, Mode']);
    });

    it('accepts true and false for the mode', async function () {
      const loop = await loadLoop({ auto: 'false' });
      errors().should.be.empty();
      loop.pid.auto.should.equal(0);
    });
  });
});

describe('PID node editor validation', function () {

  // Evaluate the editor script in pid.html to get the node definition
  const html = require('fs').readFileSync(require('path').join(__dirname, '../pid.html'), 'utf8');
  const script = html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1];
  let defaults;
  new Function('RED', script)({ nodes: { registerType: (name, definition) => { defaults = definition.defaults; } } });

  const blank = ['', '  ', 'abc', undefined, null, 'Infinity'];
  const fields = {
    setpoint: { valid: [-10, 0, '21.5'], invalid: [] },
    pb: { valid: [0, '2.5'], invalid: [-1] },
    ti: { valid: [0, '100'], invalid: [-1] },
    td: { valid: [0, '10'], invalid: [-1] },
    smooth_factor: { valid: [0, '3'], invalid: [-1] },
    integral_default: { valid: [0, '0.5', 1], invalid: [-0.1, 1.1] },
    manual_op: { valid: [0, '0.5', 1], invalid: [-0.1, 1.1] },
    max_interval: { valid: [0.1, '600'], invalid: [0, -1] },
    auto: { valid: [0, 1, '0', '1'], invalid: [-1, 0.5, 2, '5'] }
  };

  Object.entries(fields).forEach(function ([name, field]) {
    it('validates ' + name, function () {
      field.valid.forEach((value) => defaults[name].validate.call({}, value).should.be.true(String(value)));
      field.invalid.concat(blank).forEach((value) => defaults[name].validate.call({}, value).should.be.false(String(value)));
    });
  });

  it('accepts the legacy names in flows saved by earlier versions', function () {
    defaults.auto.validate.call({ enable: 0 }, undefined).should.be.true();
    defaults.manual_op.validate.call({ disabled_op: '0.3' }, undefined).should.be.true();
    defaults.manual_op.validate.call({ disabled_op: 2 }, undefined).should.be.false();
  });

  it('accepts environment variables held in the legacy names', function () {
    ['${X}', '$(X)'].forEach(function (value) {
      defaults.auto.validate.call({ enable: value }, undefined).should.be.true(value);
      defaults.manual_op.validate.call({ disabled_op: value }, undefined).should.be.true(value);
    });
    defaults.manual_op.validate.call({ disabled_op: '${X} 1' }, undefined).should.be.false();
  });

  it('accepts the default values', function () {
    Object.values(defaults).filter((d) => d.validate)
      .forEach((d) => d.validate.call({}, d.value).should.be.true(String(d.value)));
  });
});