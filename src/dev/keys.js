import { generateKeyPairSync } from 'node:crypto';

/** A throwaway service account (RSA key pair) whose token_uri points at the fake Sheets server. */
export function fakeServiceAccount(tokenUri) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    serviceAccount: {
      type: 'service_account',
      client_email: 'receipts-demo@demo-project.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      token_uri: tokenUri,
    },
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}
