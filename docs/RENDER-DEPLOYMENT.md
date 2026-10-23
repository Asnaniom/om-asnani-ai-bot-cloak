# Render deployment

This repository includes a Render Blueprint for one private Cloak dashboard instance. It is a pilot configuration for one webinar at a time; it is not evidence that the Standard plan can run six concurrent browser sessions.

## Create the service

1. In Render, create a Blueprint from this private GitHub repository and select `render.yaml`.
2. Before the first start, set `PUBLIC_ORIGIN` to the exact Render HTTPS origin, such as `https://your-service.onrender.com`.
3. Set `DASHBOARD_AUTH_USER` and a unique `DASHBOARD_AUTH_PASSWORD` of at least 16 characters.
4. Add `ZOOM_ACCOUNT_ID`, `ZOOM_S2S_CLIENT_ID`, and `ZOOM_S2S_CLIENT_SECRET` as Render environment variables.
5. Add `ZOOM_WEBHOOK_SECRET_TOKEN` only when Zoom RTMS webhooks are enabled. Configure the webhook URL as `https://your-service.onrender.com/zoom-webhook`.
6. Add an OpenRouter key only if generated answers are enabled. Keep the existing free-model policy.

The Blueprint uses a paid Standard web service, one instance, and a persistent disk mounted at `/var/data`. Profiles, knowledge, learned answers, message state, vector data, and browser profiles live below that mount. Secrets are Render environment variables and are excluded from the image build context.

## Operating limits

- Keep `numInstances: 1`. The persistent disk cannot be shared across instances.
- Automatic deploys are disabled. End active bots before deploying because disk-backed services have deployment downtime.
- The dashboard and bot proxy require HTTP Basic authentication. Only `/healthz` and signature-verified `/zoom-webhook` bypass it.
- Render exposes one port. Child bot dashboards are available through the authenticated `/bot/:meetingId/...` gateway; internal worker ports are never returned publicly.
- `/healthz` checks that the persistent state directory is readable and writable. It does not claim that Zoom credentials, admission, or a live webinar are working.

The Docker image and offline gateway checks can be verified locally. A real Linux Zoom admission remains an acceptance test for a designated test webinar after the Render service is created; this repository does not claim that test has run.
