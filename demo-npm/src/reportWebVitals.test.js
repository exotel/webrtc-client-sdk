import reportWebVitals from './reportWebVitals';
import { onCLS, onINP, onFCP, onLCP, onTTFB } from 'web-vitals';

jest.mock('web-vitals', () => ({
  onCLS: jest.fn(), onINP: jest.fn(), onFCP: jest.fn(),
  onLCP: jest.fn(), onTTFB: jest.fn(),
}));

beforeEach(() => jest.clearAllMocks());

test('registers the callback for all supported metrics, including INP', async () => {
  const callback = jest.fn();
  await reportWebVitals(callback);
  for (const register of [onCLS, onINP, onFCP, onLCP, onTTFB]) {
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(callback);
  }
});

test.each([undefined, null, false, 'invalid', {}])('ignores invalid callback %p', async callback => {
  await reportWebVitals(callback);
  for (const register of [onCLS, onINP, onFCP, onLCP, onTTFB]) {
    expect(register).not.toHaveBeenCalled();
  }
});
