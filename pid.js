/**
 * Copyright 2016 Colin Law
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 **/

module.exports = function(RED) {
  "use strict";
  
  function PID(config) {
    RED.nodes.createNode(this,config);
    let node = this;

    // Identifies the subflow instance, or returns '' if not in a subflow
    function subflowInfo() {
      const env = (name) => RED.util.evaluateNodeProperty(name, 'env', node);
      const id = env('NR_SUBFLOW_ID');
      return id ? ` (subflow instance '${env('NR_SUBFLOW_NAME') || 'unnamed'}', id ${id})` : '';
    }

    node.setpoint = Number(config.setpoint);
    node.prop_band = Number(config.pb);
    node.t_integral = Number(config.ti);
    node.t_derivative = Number(config.td);
    node.integral_default = Number(config.integral_default);
    node.integral_preset = false;   // set true when the integral is provided in a message
    node.smooth_factor = Number(config.smooth_factor);
    node.max_interval = Number(config.max_interval);
    // config.disabled_op is the legacy name
    node.manual_op = Number(config.manual_op !== undefined ? config.manual_op : config.disabled_op);
    
    // bumpless auto/manual transfer, not present in flows saved by earlier versions
    node.bumpless = Boolean(config.bumpless);
    node.manual_hold = undefined;     // output held in manual following a bumpless transfer
    node.transfer_pending = false;    // integral to be adjusted following a change to auto
    node.last_output = undefined;     // the last power value sent

    // Check the configured values, which may have come from environment variables
    // or a hand edited flow, and so not have been validated by the editor
    const atLeastZero = (value) => value >= 0;
    const zeroToOne = (value) => value >= 0 && value <= 1;
    const configChecks = [
      ['Setpoint', config.setpoint, () => true],
      ['Proportional Band', config.pb, atLeastZero],
      ['Integral Time', config.ti, atLeastZero],
      ['Derivative Time', config.td, atLeastZero],
      ['Initial Integral', config.integral_default, zeroToOne],
      ['Derivative Smooth Factor', config.smooth_factor, atLeastZero],
      ['Max Sample Interval', config.max_interval, (value) => value > 0],
      ['Manual Output Power', config.manual_op !== undefined ? config.manual_op : config.disabled_op, zeroToOne]
    ];
    const invalid = configChecks
      .filter(([, value, inRange]) => {
        const number = parseNumber(value);
        return Number.isNaN(number) || !inRange(number);
      })
      .map(([label]) => label);
    // the mode also accepts true/false, as may be supplied by an environment variable
    const mode = parseBoolean(config.auto !== undefined ? config.auto : config.enable);
    if (Number.isNaN(mode)) {
      invalid.push('Mode');
    }
    if (invalid.length > 0) {
      // do not run with an invalid configuration, no output is sent
      node.error(`Invalid configuration: ${invalid.join(', ')}${subflowInfo()}`);
      node.status({fill:'red', shape:'dot', text:'Invalid configuration'});
      return;
    }
    node.auto = mode;
    // clear any status left over from a previous deployment
    node.status({});

    // Parameters that can be set by msg.<name> or by msg.topic.  They are
    // applied in this order, so integral is clamped using any new prop_band.
    const PARAMETERS = ['setpoint', 'enable', 'auto', 'prop_band', 't_integral', 't_derivative',
      'smooth_factor', 'max_interval', 'disabled_op', 'manual_op', 'integral_default', 'integral'];

    this.on('input', function(msg) {
      let newMsg = null;
      const wasAuto = Boolean(node.auto);
      // set by setParameter() if this message supplies these values
      node.received_manual_op = false;
      node.received_integral = false;

      // Using msg.* to change specific PID property.
      for (const name of PARAMETERS) {
        if (msg.hasOwnProperty(name)) {
          setParameter(name, msg[name]);
        }
      }
      const isParameter = PARAMETERS.includes(msg.topic);
      if (isParameter) {
        setParameter(msg.topic, msg.payload);
      }
      handleTransfer(wasAuto);

      if (!isParameter) {
        // anything else is assumed to be a process value
        node.pv = parseNumber(msg.payload);   // this may give NaN which is handled in runControlLoop
        if (Number.isNaN(node.pv)) {
          node.warn(`Invalid process value passed in. Output set to manual value${subflowInfo()}`);
        }
        newMsg = runControlLoop();
      } else if (msg.topic === 'auto' || msg.topic === 'enable') {   // 'enable' is the legacy name
        // if now in auto just clear the status, can't do more until a pv sample is received
        if (node.auto && !wasAuto) {
          node.status({});
        } else if (wasAuto && !node.auto) {
          // now in manual, force the power to the manual value immediately
          node.last_output = manualOutput();
          newMsg = {payload: node.last_output};
          node.status({fill:'yellow',shape:'dot',text:'Manual'});
        }
      }
      // if there is a message to send then merge in properties from old message as they should be preserved
      if (newMsg) {
        for (let attrname in msg) {
          if (!newMsg.hasOwnProperty(attrname)) {
            newMsg[attrname] = msg[attrname];
          }
        }
      }
      node.send(newMsg);
    });

    // The output to use when in manual, or when a power value cannot be calculated
    function manualOutput() {
      return node.manual_hold !== undefined ? node.manual_hold : node.manual_op;
    }

    // Implement bumpless auto/manual transfer, if it is selected
    function handleTransfer(wasAuto) {
      const isAuto = Boolean(node.auto);
      if (node.bumpless && wasAuto !== isAuto) {
        // if in manual hold the current output, the integral is adjusted on return to auto
        node.manual_hold = isAuto ? undefined : node.last_output;
        node.transfer_pending = isAuto;
      }
      // values explicitly supplied take precedence over the transfer
      if (node.received_manual_op) {
        node.manual_hold = undefined;
      }
      if (node.received_integral || !isAuto) {
        node.transfer_pending = false;
      }
    }

    // Returns the value as a finite number, or NaN if it is not a number or a
    // string containing one.
    function parseNumber(value) {
      const isNumeric = typeof value === 'number' ||
        (typeof value === 'string' && value.trim() !== '');
      const number = isNumeric ? Number(value) : NaN;
      return Number.isFinite(number) ? number : NaN;
    }

    // Returns 1 or 0, or NaN if the value is not a recognised boolean.
    function parseBoolean(value) {
      if ([true, 1, '1', 'true'].includes(value)) {
        return 1;
      }
      if ([false, 0, '0', 'false'].includes(value)) {
        return 0;
      }
      return NaN;
    }

    // Allowed ranges for parameters received in messages
    const RANGES = {
      prop_band: (value) => value >= 0,
      t_integral: (value) => value >= 0,
      t_derivative: (value) => value >= 0,
      smooth_factor: (value) => value >= 0,
      max_interval: (value) => value > 0,
      manual_op: (value) => value >= 0 && value <= 1,
      disabled_op: (value) => value >= 0 && value <= 1
    };

    // Apply a parameter received in a message, ignoring it if it is invalid.
    function setParameter(name, value) {
      const isMode = name === 'auto' || name === 'enable';
      const parsed = isMode ? parseBoolean(value) : parseNumber(value);
      if (Number.isNaN(parsed) || (RANGES.hasOwnProperty(name) && !RANGES[name](parsed))) {
        node.warn(`Invalid ${name} value passed in. Value ignored${subflowInfo()}`);
      } else if (name === 'integral') {
        setIntegral(parsed);
        node.received_integral = true;
      } else if (name === 'manual_op' || name === 'disabled_op') {
        node.manual_op = parsed;
        node.received_manual_op = true;
      } else {
        node[isMode ? 'auto' : name] = parsed;
      }
    }

    // Set the integral term directly.  The value is in the same units as the
    // integral reported in the output message, so a value read from the output
    // can be fed back in.  It is clamped to +-prop_band/2, as the integral is
    // in the control loop, so that it cannot push the zero power point outside
    // the proportional band.
    // If this is called before the first process value has been received then
    // the value is remembered and applied in place of integral_default when the
    // loop initialises.
    function setIntegral(value) {
      if (isNaN(value)) {
        return;
      }
      const pbo2 = node.prop_band/2.0;
      if (value >  pbo2) value =  pbo2;
      if (value < -pbo2) value = -pbo2;
      node.integral = value;
      node.integral_preset = true;
    }

    function runControlLoop() {
      //node.log("pv, setpoint, prop_band, t_integral, t_derivative, integral_default, smooth_factor, max_interval, auto, manual_op");
      //node.log(node.pv + " " + node.setpoint + " " + node.prop_band + " " + node.t_integral + " " + node.t_derivative + " " + node.integral_default + " " + node.smooth_factor + " " + node.max_interval + " " + node.auto + " " + node.manual_op);
      let ans;
      let power
      let proportional
      node.status({});
      // check we have a good pv value
      if (!isNaN(node.pv) && isFinite(node.pv)) {
        // even if we are in manual (auto == 0 or false) then run through the calcs to keep the derivative up to date
        // but lock the integral and set power to appropriate value at the end
        const time = Date.now();
        let integral_locked = false;
        let factor;
        if (node.last_sample_time) {
          const delta_t = (time - node.last_sample_time)/1000;  // seconds
          if (delta_t <= 0 || delta_t > node.max_interval) {
            // too long since last sample so leave integral as is and set deriv to zero
            node.derivative = 0
            // also set the smoothed value to the latest value to prevent spike when data recovers
            node.smoothed_value = node.pv
          } else {
            if (node.smooth_factor > 0) {
              // A derivative smoothing factor has been supplied
              // smoothing time constant is td/factor but with a min of delta_t to stop overflows
              const ts = Math.max(node.t_derivative/node.smooth_factor, delta_t);
              factor = 1.0/(ts/delta_t);
            } else {
              // no integral smoothing so factor is 1, this makes smoothed_value the previous pv
              factor = 1.0;
            }
            const delta_v = (node.pv - node.smoothed_value) * factor;
            node.smoothed_value = node.smoothed_value + delta_v
            //node.log( "factor " + factor.toFixed(3) + " delta_t " + delta_t + " delta_v " + delta_v.toFixed(3) +
            //  " smoothed " + node.smoothed_value.toFixed(3));
            node.derivative = node.t_derivative * delta_v/delta_t;
            
            // lock the integral if abs(previous integral + error) > prop_band/2
            // as this means that P + I is outside the linear region so power will be 0 or full
            // also lock if in manual
            const error = node.pv - node.setpoint;
            const pbo2 = node.prop_band/2.0;
            if ((Math.abs(error + node.integral) < pbo2)  && node.auto) {
              integral_locked = false;
              if (node.t_integral <= 0) {
                // t_integral is zero (or silly), set integral to one end or the other
                // or half way if exactly on sp
                node.integral = Math.sign(error) * pbo2;
              } else {
                node.integral = node.integral + error * delta_t/node.t_integral;
              }
            } else {
              //node.log("Locking integral");
              integral_locked = true;
            }
            // clamp to +- 0.5 prop band widths so that it cannot push the zero power point outside the pb
            // do this here rather than when integral is updated to allow for the fact that the pb may change dynamically
            if ( node.integral < -pbo2 ) {
              node.integral = -pbo2;
            } else if (node.integral > pbo2) {
              node.integral = pbo2;
            }
          }
            
        } else {
            // first time through so initialise context data
            node.smoothed_value = node.pv;
            if (!node.integral_preset) {
              // setup the integral term so that the power out would be integral_default if pv=setpoint
              node.integral = (0.5 - node.integral_default)*node.prop_band;
            }
            node.derivative = 0.0;
            node.last_power = 0.0;  // power last time through
        }
        
        proportional = node.pv - node.setpoint;
        if (node.transfer_pending) {
          // just changed to auto, set the integral so that the output does not change,
          // as far as the +- 0.5 prop band limit on the integral allows
          if (node.last_output !== undefined && node.prop_band > 0) {
            const pbo2 = node.prop_band/2.0;
            const integral = (0.5 - node.last_output)*node.prop_band - proportional - node.derivative;
            node.integral = Math.min(Math.max(integral, -pbo2), pbo2);
          }
          node.transfer_pending = false;
        }
        if (node.prop_band == 0) {
          // prop band is zero so drop back to on/off control with zero hysteresis
          if (proportional > 0) {
            power = 0.0;
          } else if (proportional < 0) {
            power = 1.0;
          } else {
            // exactly on sp so leave power as it was last time round
            power = node.last_power;
          }
        } else {
          power = -1.0/node.prop_band * (proportional + node.integral + node.derivative) + 0.5;
        }
        // set power to manual value if the loop is not in auto
        if (!node.auto) {
          power = manualOutput();
          node.status({fill:"yellow",shape:"dot",text:"Manual"});
        } else if (integral_locked) {
          node.status({fill:"green",shape:"dot",text:"Integral Locked"});
        } else {
          node.status({fill:"green",shape:"dot"});
        }
        node.last_sample_time = time;
      } else {
        // pv is not a good number so set power to manual value
        power = manualOutput();
        node.status({fill:"red",shape:"dot",text:"Bad PV"});
      }
      // if NaN vaues have been entered for params or something drastic has gone wrong
      // then set power to manual value
      if (isNaN(power)) {
        power = manualOutput();
      }
      if (power < 0.0) {
        power = 0.0;
      } else if (power > 1.0) {
        power = 1.0;
      }
      node.last_power = power;
      node.last_output = power;
      ans =  {payload: power, pv: node.pv, setpoint: node.setpoint, proportional: proportional, integral: node.integral, 
        derivative: node.derivative, smoothed_value: node.smoothed_value}
      return ans;
    }
  }
  RED.nodes.registerType("PID",PID);
}