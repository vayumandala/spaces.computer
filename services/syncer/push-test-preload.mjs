// Loaded into the syncer under test with node --import. Redirects POSTs to the
// browser push services to a local sink, with the original URL in a header.
// The service itself only accepts the real push hosts over https.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input);
  if (!process.env.PUSH_TEST_SINK || !/^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com)\//.test(url)) {
    return realFetch(input, init);
  }
  return realFetch(process.env.PUSH_TEST_SINK, {
    ...init,
    redirect: "manual",
    headers: { ...init.headers, "x-original-url": url },
  });
};
