# Party Photo Wall

A photo wall for parties. Guests open a link on their phones, take or pick a photo, add a caption and post it.
Each new photo pops up full screen on the projector, develops like a polaroid, and then joins a slowly rotating
collage. After the party, you download every original photo in one zip.

![The projector wall](docs/wall.jpg)

| Guest's phone | New photo on the wall |
|---|---|
| <img src="docs/phone.jpg" width="260" alt="Upload page on a phone"> | <img src="docs/spotlight.jpg" width="520" alt="New photo spotlight"> |

- **Nothing to install for guests.** It's a web page, and it works on any phone browser.
- **Works on any network.** Guests can use cellular or any Wi-Fi. The server opens a free public link through
  Cloudflare, or you can use your own domain.
- **Runs on your laptop.** No accounts, no cloud storage. Photos are saved at full quality in `./uploads`.
- **Admin page** for removing photos and downloading everything (photos plus a CSV of captions and times).

## Quick start

You need [Node.js](https://nodejs.org) 22.9 or newer, and [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
for the public link (`brew install cloudflared` on a Mac).

```bash
git clone https://github.com/omshah2006/party-photo-wall.git
cd party-photo-wall
npm install
cp .env.example .env     # then edit EVENT_TITLE and ADMIN_KEY
npm start
```

The terminal prints three links:

| Page | Who | Where |
|---|---|---|
| Upload page | guests | the public `https://….trycloudflare.com` link (or your domain) |
| Projector wall | the laptop connected to the projector | `http://localhost:3000/wall` |
| Admin | you | `http://localhost:3000/admin?key=<ADMIN_KEY>` |

Open the wall on the projector and press **F** (or double-click) for fullscreen. The wall shows the upload link
under the title, so guests can type it in. If you'd rather have a QR code, print or display `http://localhost:3000/qr.svg`.

## Settings

Put these in `.env` (see [`.env.example`](.env.example)):

| Variable | What it does |
|---|---|
| `EVENT_TITLE` | The big title on the guest page and the wall. Default: `Photo Wall` |
| `ADMIN_KEY` | Password for the admin page. If unset, a random one is printed at startup |
| `PUBLIC_URL` + `TUNNEL_TOKEN` | Use your own domain instead of a random link (see below) |
| `PORT` | Default `3000` |
| `LOCAL_ONLY=1` | Skip the public link; guests must be on the same Wi-Fi as the laptop |
| `CLOUDFLARED` | Path to `cloudflared` if it isn't on your `PATH` or in `./bin/` |

The wall also takes URL options: `/wall?max=8` changes how many polaroids are on screen at once (default 5,
in a hand-placed collage; any other number uses a grid), and `/wall?title=...` overrides the title.

## Getting guests connected

By default the server starts a free Cloudflare quick tunnel and prints a link like
`https://some-random-words.trycloudflare.com`. Guests can reach it from any network. Campus and venue Wi-Fi
often blocks phones from reaching a laptop directly, which is why this is the default.

- The link changes each time you restart the server. The wall always shows the current one.
- If the laptop sleeps or the Wi-Fi drops, the server notices and opens a new link automatically.
- On a Mac, the server keeps the computer and display awake while it runs. Closing the lid still sleeps it.

### Use your own domain

A domain gives you a short, permanent address that you can print on invitations. You need a domain on Cloudflare
(buying it through Cloudflare is simplest).

1. In the Cloudflare dashboard go to **Zero Trust → Networks → Tunnels → Create a tunnel**, choose
   **Cloudflared**, and give it a name.
2. On the install step, copy the token: the long string starting with `eyJ` in the command shown.
   You don't need to run that command.
3. Under **Published application routes** (sometimes called **Public hostnames**), add a route: pick your domain,
   leave the subdomain blank or use something like `photos`, and set the service to `HTTP` → `localhost:3000`.
   *Hostname routes* are a different, private feature, so don't use those.
4. In `.env`, set `PUBLIC_URL=https://your.domain` and `TUNNEL_TOKEN=<the token>`, then `npm start`.

Keep the token secret; anyone with it can serve traffic on your domain. You can rotate it from the tunnel's page.

## During the party

- Anyone with the link can upload, so share it only with guests. Remove anything unwanted from the admin page;
  it disappears from the wall immediately.
- Photos are kept at full quality, up to 30 MB each. Restarting the server keeps everything.

## After the party

On the admin page, click **Download all (.zip)**. You get every original photo, numbered in upload order,
plus `photos.csv` with captions and upload times. The files also stay in `./uploads/`.
To start fresh for the next event, stop the server and delete the `uploads/` folder.

## How it works

One small Node/Express server ([`server.js`](server.js)) with three plain HTML pages in [`public/`](public).
Uploads go to disk with `multer`, and the photo list is a JSON file. Pages get live updates over Server-Sent
Events, with polling as a fallback because some proxies buffer the stream. `cloudflared` provides the public link,
and the server health-checks the link from the outside and restarts it if it stops working.

## License

[MIT](LICENSE)
