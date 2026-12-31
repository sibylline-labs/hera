/** An accounts Worker: a sign-in callback that sets two cookies on a 302, an echo, and a crash. */
export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url)
    if (pathname.endsWith("/crash")) {
      throw new RangeError("db password is hunter2")
    }
    const headers = new Headers()
    headers.append("set-cookie", "sid=1; Path=/; HttpOnly; Secure")
    headers.append("set-cookie", "refresh=2; Path=/; Expires=Wed, 09 Jun 2032 10:18:14 GMT; HttpOnly")
    if (pathname.endsWith("/callback")) {
      headers.set("location", "/landed")
      return new Response(null, { status: 302, headers })
    }
    const { method } = request
    return Response.json(
      {
        method,
        path: pathname + search,
        headers: Object.fromEntries(
          ["cookie", "origin", "content-type", "authorization"].map((name) => [name, request.headers.get(name)])
        ),
        body: await request.text(),
      },
      { status: 201, headers }
    )
  },
}
