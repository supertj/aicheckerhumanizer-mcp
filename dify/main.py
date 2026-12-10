from dify_plugin import DifyPluginEnv, Plugin

# A rewrite call returns within about client.HUMANIZE_WAIT (90) seconds.
plugin = Plugin(DifyPluginEnv(MAX_REQUEST_TIMEOUT=120))

if __name__ == "__main__":
    plugin.run()
