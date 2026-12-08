import { launchErrorReport } from '../command-output.ts';
import { parseLogcatLine } from '../stimd/logs/android.ts';
import { parseLogStreamLine } from '../stimd/logs/ios.ts';

test('device JavaScript failures remain visible without a client or Metro copy', () => {
  const android = parseLogcatLine('09-08 15:00:00.000 E/ReactNativeJS( 123): startup failed');
  const ios = parseLogStreamLine(
    JSON.stringify({
      eventType: 'logEvent',
      messageType: 'Error',
      eventMessage: 'startup failed',
      subsystem: 'com.facebook.react.log',
      category: 'javascript',
    }),
  );
  expect(launchErrorReport([{ ...android, platform: 'android' }]).lines).toEqual(['startup failed']);
  expect(launchErrorReport([{ ...ios, platform: 'ios' }]).lines).toEqual(['startup failed']);
});

test('a device line the serving plugin declares an app error prints instead of joining the device count', () => {
  const report = launchErrorReport([
    { src: 'device', platform: 'ios', level: 'error', event: 'app_error', msg: 'NitroUI Renderer Error: boom' },
    { src: 'device', platform: 'ios', level: 'error', msg: 'system noise' },
  ]);
  expect(report.lines).toEqual(['NitroUI Renderer Error: boom']);
  expect(report.summary).toMatch(/^1 general device error-level record/);
});
