module.exports = async function (req, res) {
  try {
    const target = new URL(
      req.url,
      "https://zuckerbotadm.duckdns.org:28443"
    );

    const headers = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers["content-length"];

    const options = {
      method: req.method,
      headers
    };

    if (!["GET", "HEAD"].includes(req.method)) {
      options.body = req;
      options.duplex = "half";
    }

    const response = await fetch(target, options);

    res.status(response.status);

    response.headers.forEach((value, key) => {
      if (!["transfer-encoding", "connection"].includes(key.toLowerCase())) {
        res.setHeader(key, value);
      }
    });

    const body = Buffer.from(await response.arrayBuffer());
    return res.end(body);
  } catch (error) {
    console.error("[ADMIN PROXY]", error);
    return res.status(502).json({
      error: "Falha ao conectar com a API administrativa."
    });
  }
};

module.exports.config = {
  api: {
    bodyParser: false
  }
};
