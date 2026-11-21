# Mail

The standalone Stacks product app for [Mail](https://github.com/mail-os/mail). The current preview explains self-hosting and the planned hosted offers. The Mail engine provides webmail and the standard mail protocols.

## Run the preview

```bash
bun install --frozen-lockfile
cp .env.example .env
./buddy key:generate
./buddy dev --frontend --with-localhost
```

Open [localhost:3270](http://localhost:3270). The public pages are written in stx and styled with ts-css. The preview compares deployment options without taking hosted signups or payments.

Set `MAIL_WEBMAIL_ORIGIN` to an existing Mail inbox origin to expose its sign-in link in the header.

## Verify the Mail package

```bash
bun run typecheck
bun run typecheck:views
./buddy lint
bun run test:mail
```

The Mail compatibility check runs the binary from the pinned `@stacksjs/mail` dependency with a temporary database and loopback-only listeners. It verifies a webmail sign-in, self-delivery, and retrieval from Inbox and Sent.

Follow implementation and launch gates in the [Mail roadmap](https://github.com/mail-os/mail/issues/26).
