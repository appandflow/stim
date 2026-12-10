import 'react-native-unistyles/mocks';
import 'react-native-gesture-handler/jestSetup';

import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { BarcodeScanningResult } from 'expo-camera';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import '@/design/unistyles';

import { pair } from '@/lib/connection';
import { saveMac } from '@/lib/macs';

import { Pair } from './pair';

jest.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ dismiss: jest.fn(), dismissTo: jest.fn() }),
}));
jest.mock('expo-camera', () => ({
  CameraView: (props: object) => {
    const { View } = jest.requireActual('react-native');
    return <View {...props} testID="camera" />;
  },
  useCameraPermissions: () => [{ granted: true }, jest.fn()],
}));
jest.mock('@/hooks/machines', () => ({ CLIENT: 'mobile', useMacs: () => ({ reload: jest.fn() }) }));
jest.mock('@/lib/connection', () => ({ pair: jest.fn() }));
jest.mock('@/lib/macs', () => ({ saveMac: jest.fn(), renameMac: jest.fn() }));
jest.mock('@/components/icon', () => ({ Icon: () => null }));
jest.mock('@/components/touch', () => ({
  Touch: (props: object) => {
    const { Pressable } = jest.requireActual('react-native');
    return <Pressable {...props} />;
  },
}));
jest.mock('@/components/button', () => ({
  Button: ({ title, onPress }: { title: string; onPress: () => void }) => {
    const { Pressable, Text } = jest.requireActual('react-native');
    return (
      <Pressable onPress={onPress} accessibilityLabel={title}>
        <Text>{title}</Text>
      </Pressable>
    );
  },
  IconButton: () => null,
}));
jest.mock('react-native-transformer-text-input', () => ({
  Transformer: class {},
  TransformerTextInput: jest.requireActual('react-native').TextInput,
}));

const scanned = {
  type: 'qr',
  data: JSON.stringify({
    v: 2,
    name: 'Fixture Mac',
    endpoint: 'ws://127.0.0.1:1',
    pairingToken: 'TzVwCxX0F3_3bAXKpgOSMq7xNgGMdHUpcnWL3yIrj5w',
    fingerprint: 'kM6qZt0yD3R8oN1vWlFc2sB9eHjXaQ4uYiPg7rTkLmE',
  }),
} as BarcodeScanningResult;
const pairing = jest.mocked(pair);

const scan = (data: BarcodeScanningResult = scanned) =>
  act(async () => screen.getByTestId('camera').props.onBarcodeScanned(data));
const connect = () => act(async () => fireEvent.press(screen.getByText('Connect')));

beforeEach(() => {
  jest.clearAllMocks();
  pairing.mockRejectedValue(new Error('Cannot reach Fixture Mac'));
});

test('a failed QR stays paused, including queued scans, until Retry', async () => {
  await render(
    <GestureHandlerRootView>
      <I18nProvider i18n={i18n}>
        <Pair />
      </I18nProvider>
    </GestureHandlerRootView>,
  );
  const callback = screen.getByTestId('camera').props.onBarcodeScanned as (result: BarcodeScanningResult) => void;
  await act(async () => callback(scanned));
  await connect();
  expect(pairing).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Cannot reach Fixture Mac')).toBeTruthy();
  await act(async () => {
    callback(scanned);
    callback(scanned);
  });
  expect(pairing).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Cannot reach Fixture Mac')).toBeTruthy();
  expect(saveMac).not.toHaveBeenCalled();
  expect(screen.getByTestId('camera').props.onBarcodeScanned).toBeUndefined();

  await fireEvent.press(screen.getByText('Retry'));
  expect(screen.queryByText('Cannot reach Fixture Mac')).toBeNull();
  await scan();
  await connect();
  expect(pairing).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Cannot reach Fixture Mac')).toBeTruthy();
});

test('manual choice defaults to the single JSON pairing code field, clears the failed scan, and returning to the camera permits a new attempt', async () => {
  await render(
    <GestureHandlerRootView>
      <I18nProvider i18n={i18n}>
        <Pair />
      </I18nProvider>
    </GestureHandlerRootView>,
  );
  await scan();
  await connect();
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  expect(screen.queryByText('Cannot reach Fixture Mac')).toBeNull();
  expect(screen.queryByTestId('camera')).toBeNull();
  expect(screen.getByLabelText('Pairing code')).toBeTruthy();
  expect(screen.queryByLabelText('Endpoint')).toBeNull();
  expect(screen.queryByLabelText('Pairing token')).toBeNull();

  await fireEvent.press(screen.getByText('Scan a QR Code Instead'));
  await scan();
  await connect();
  expect(pairing).toHaveBeenCalledTimes(2);
});

test('an unrelated QR can be followed by a pairing QR without Retry', async () => {
  await render(
    <GestureHandlerRootView>
      <I18nProvider i18n={i18n}>
        <Pair />
      </I18nProvider>
    </GestureHandlerRootView>,
  );
  await act(async () =>
    screen.getByTestId('camera').props.onBarcodeScanned({ ...scanned, data: 'https://example.com' }),
  );
  expect(pairing).not.toHaveBeenCalled();
  expect(screen.queryByText('Retry')).toBeNull();
  await scan();
  await connect();
  expect(pairing).toHaveBeenCalledTimes(1);
});

const remote = (endpoint: string) => ({ ...scanned, data: JSON.stringify({ ...JSON.parse(scanned.data), endpoint }) });

test('a scanned code shows its host and connects only after Connect', async () => {
  await render(
    <GestureHandlerRootView>
      <I18nProvider i18n={i18n}>
        <Pair />
      </I18nProvider>
    </GestureHandlerRootView>,
  );
  await scan(remote('wss://evil.example.com:7443'));
  expect(pairing).not.toHaveBeenCalled();
  expect(screen.getByText('evil.example.com')).toBeTruthy();
  expect(screen.getByText(/not a Tailscale/)).toBeTruthy();

  await fireEvent.press(screen.getByText('Cancel'));
  expect(pairing).not.toHaveBeenCalled();
  expect(screen.getByTestId('camera').props.onBarcodeScanned).toBeDefined();

  await scan(remote('wss://mac.tail1234.ts.net'));
  expect(screen.getByText('mac.tail1234.ts.net')).toBeTruthy();
  expect(screen.queryByText(/not a Tailscale/)).toBeNull();
  await fireEvent.press(screen.getByText('Cancel'));
  await scan(remote('ws://127.0.0.1:1'));
  expect(screen.queryByText(/not a Tailscale/)).toBeNull();
});

test('manual endpoint and token entry waits for Connect, warns for non-Tailscale hosts, and Cancel restores what was typed', async () => {
  await render(
    <GestureHandlerRootView>
      <I18nProvider i18n={i18n}>
        <Pair />
      </I18nProvider>
    </GestureHandlerRootView>,
  );
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  await fireEvent.press(screen.getByText('Enter Endpoint and Token Manually'));
  await fireEvent.changeText(screen.getByLabelText('Endpoint'), 'wss://evil.example.com');
  await fireEvent.changeText(screen.getByLabelText('Pairing token'), 'kp7CvKCHww1rpbHjqsuHFhKCp0yAlBBLVKNdFQ0ngI4');
  await fireEvent.press(screen.getByText('Pair'));
  await screen.findByText('evil.example.com');
  expect(screen.getByText(/not a Tailscale/)).toBeTruthy();
  expect(pairing).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByText('Cancel'));
  expect(screen.getByLabelText('Endpoint').props.value).toBe('wss://evil.example.com');
  expect(screen.getByLabelText('Pairing token').props.defaultValue).toBe('kp7CvKCHww1rpbHjqsuHFhKCp0yAlBBLVKNdFQ0ngI4');
  expect(pairing).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByText('Pair'));
  await screen.findByText('evil.example.com');
  await connect();
  expect(pairing).toHaveBeenCalledWith(
    'wss://evil.example.com',
    { pairingToken: 'kp7CvKCHww1rpbHjqsuHFhKCp0yAlBBLVKNdFQ0ngI4' },
    expect.any(String),
    'mobile',
  );
  expect(screen.getByText('Cannot reach Fixture Mac')).toBeTruthy();
  expect(screen.getByLabelText('Endpoint')).toBeTruthy();
  expect(screen.getByLabelText('Pairing token').props.defaultValue).toBe('');
});

test('a pasted JSON pairing code or stim pair --json output goes to Connect with its fingerprint and Cancel leaves the field empty', async () => {
  await render(
    <GestureHandlerRootView>
      <I18nProvider i18n={i18n}>
        <Pair />
      </I18nProvider>
    </GestureHandlerRootView>,
  );
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  await fireEvent.changeText(screen.getByLabelText('Pairing code'), ` ${remote('wss://mac.tail1234.ts.net').data}\n`);
  await fireEvent.press(screen.getByText('Pair'));
  await screen.findByText('mac.tail1234.ts.net');

  await fireEvent.press(screen.getByText('Cancel'));
  expect(screen.getByLabelText('Pairing code').props.value).toBe('');
  expect(screen.queryByLabelText('Pairing token')).toBeNull();

  const wrapped = JSON.stringify({ qr: JSON.parse(scanned.data) });
  await fireEvent.changeText(screen.getByLabelText('Pairing code'), wrapped);
  await fireEvent.press(screen.getByText('Pair'));
  await screen.findByText('127.0.0.1');
  await connect();
  expect(pairing).toHaveBeenCalledWith(
    'ws://127.0.0.1:1',
    {
      pairingToken: 'TzVwCxX0F3_3bAXKpgOSMq7xNgGMdHUpcnWL3yIrj5w',
      fingerprint: 'kM6qZt0yD3R8oN1vWlFc2sB9eHjXaQ4uYiPg7rTkLmE',
    },
    expect.any(String),
    'mobile',
  );
  expect(screen.getByLabelText('Pairing code').props.value).toBe('');
});

test('invalid JSON or a plain URL in the pairing code field shows an error, keeps the input, and switching modes clears errors', async () => {
  await render(
    <GestureHandlerRootView>
      <I18nProvider i18n={i18n}>
        <Pair />
      </I18nProvider>
    </GestureHandlerRootView>,
  );
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));

  await fireEvent.changeText(screen.getByLabelText('Pairing code'), '{"v":2,"endpoint":');
  await fireEvent.press(screen.getByText('Pair'));
  expect(screen.getByText('This is not a Stim pairing code.')).toBeTruthy();
  expect(screen.getByLabelText('Pairing code').props.value).toBe('{"v":2,"endpoint":');
  expect(screen.queryByText('Connect')).toBeNull();

  await fireEvent.changeText(screen.getByLabelText('Pairing code'), 'wss://mac.tail1234.ts.net:7443');
  await fireEvent.press(screen.getByText('Pair'));
  expect(screen.getByText('This is not a Stim pairing code.')).toBeTruthy();
  expect(screen.getByLabelText('Pairing code').props.value).toBe('wss://mac.tail1234.ts.net:7443');
  expect(screen.queryByText('Connect')).toBeNull();

  await fireEvent.press(screen.getByText('Enter Endpoint and Token Manually'));
  expect(screen.queryByText('This is not a Stim pairing code.')).toBeNull();
  expect(screen.getByLabelText('Endpoint')).toBeTruthy();

  await fireEvent.changeText(screen.getByLabelText('Endpoint'), 'not-a-url');
  await fireEvent.press(screen.getByText('Pair'));
  expect(screen.getByText('The endpoint is not a ws:// or wss:// URL.')).toBeTruthy();

  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  expect(screen.queryByText('The endpoint is not a ws:// or wss:// URL.')).toBeNull();
  expect(screen.getByLabelText('Pairing code')).toBeTruthy();

  await fireEvent.press(screen.getByText('Enter Endpoint and Token Manually'));
  await fireEvent.press(screen.getByText('Scan a QR Code Instead'));
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  expect(screen.getByLabelText('Pairing code')).toBeTruthy();
  expect(screen.queryByLabelText('Pairing token')).toBeNull();
});

test('switching modes clears pasted codes and manual tokens instead of retaining credentials', async () => {
  await render(
    <GestureHandlerRootView>
      <I18nProvider i18n={i18n}>
        <Pair />
      </I18nProvider>
    </GestureHandlerRootView>,
  );
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  await fireEvent.changeText(screen.getByLabelText('Pairing code'), scanned.data);

  await fireEvent.press(screen.getByText('Enter Endpoint and Token Manually'));
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  expect(screen.getByLabelText('Pairing code').props.value).toBe('');

  await fireEvent.changeText(screen.getByLabelText('Pairing code'), scanned.data);
  await fireEvent.press(screen.getByText('Scan a QR Code Instead'));
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  expect(screen.getByLabelText('Pairing code').props.value).toBe('');

  await fireEvent.press(screen.getByText('Enter Endpoint and Token Manually'));
  await fireEvent.changeText(screen.getByLabelText('Endpoint'), 'wss://mac.tail1234.ts.net:7443');
  await fireEvent.changeText(screen.getByLabelText('Pairing token'), 'kp7CvKCHww1rpbHjqsuHFhKCp0yAlBBLVKNdFQ0ngI4');
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  await screen.findByLabelText('Pairing code');

  await fireEvent.press(screen.getByText('Enter Endpoint and Token Manually'));
  expect(screen.getByLabelText('Pairing token').props.defaultValue).toBe('');

  await fireEvent.changeText(screen.getByLabelText('Pairing token'), 'kp7CvKCHww1rpbHjqsuHFhKCp0yAlBBLVKNdFQ0ngI4');
  await fireEvent.press(screen.getByText('Scan a QR Code Instead'));
  await screen.findByTestId('camera');
  await fireEvent.press(screen.getByText('Paste Pairing Code Instead'));
  await fireEvent.press(screen.getByText('Enter Endpoint and Token Manually'));
  expect(screen.getByLabelText('Pairing token').props.defaultValue).toBe('');
});
