import { pluginCheckoutParam } from '../integrations/plugin-offload.ts';

test('a build machine accepts a plain checkout name and a second checkout reached by leading ../ segments only', () => {
  expect(pluginCheckoutParam({ name: 'shop-app', sibling: '../../.exact/exact2/scroll-zoom' })).toEqual({
    name: 'shop-app',
    sibling: '../../.exact/exact2/scroll-zoom',
  });
  expect(pluginCheckoutParam({ name: 'shop-app' })).toEqual({ name: 'shop-app', sibling: null });
  for (const bad of [
    { name: '../escape' },
    { name: '店' },
    { name: 'shop-app', sibling: '/Users/someone/.exact/exact2/scroll-zoom' },
    { name: 'shop-app', sibling: '../../.exact/../../etc' },
    { name: 'shop-app', sibling: 'exact2' },
  ])
    expect(pluginCheckoutParam(bad)).toBeNull();
});
