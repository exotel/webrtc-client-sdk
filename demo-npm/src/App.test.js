import { render, screen } from '@testing-library/react';
import App from './App';

// Do not load SIP/WebRTC or connect to a real phone in a component test.
jest.mock('@exotel-npm-dev/webrtc-client-sdk', () => ({
  ExotelWebClient: jest.fn().mockImplementation(() => ({})),
}));

test('offers registration before making any calls', () => {
  render(<App />);
  expect(screen.getByRole('button', { name: 'Register', exact: true })).toBeInTheDocument();
  expect(screen.getByText('Not Registered')).toBeInTheDocument();
});
