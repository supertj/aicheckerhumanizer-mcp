defmodule AiCheckerHumanizer.MixProject do
  use Mix.Project

  @version "0.1.0"
  @repo_url "https://github.com/supertj/aicheckerhumanizer-mcp"
  @source_url @repo_url <> "/tree/main/elixir"

  def project do
    [
      app: :ai_checker_humanizer,
      version: @version,
      elixir: "~> 1.15",
      start_permanent: Mix.env() == :prod,
      deps: deps(),
      description: "Elixir client for the AI Checker Humanizer AI detection and humanizer API.",
      package: package(),
      name: "AiCheckerHumanizer",
      source_url: @source_url,
      docs: docs()
    ]
  end

  def application do
    [extra_applications: [:logger]]
  end

  defp deps do
    [
      {:req, "~> 0.7.5"},
      {:plug, "~> 1.20", only: :test},
      {:ex_doc, "~> 0.40.5", only: :dev, runtime: false}
    ]
  end

  defp package do
    [
      licenses: ["MIT"],
      links: %{
        "AI Detector API" => "https://aicheckerhumanizer.com/ai-detector-api",
        "AI Humanizer API" => "https://aicheckerhumanizer.com/ai-humanizer-api",
        "GitHub" => @source_url
      },
      files: ~w(lib mix.exs README.md LICENSE CHANGELOG.md)
    ]
  end

  defp docs do
    [
      main: "readme",
      extras: ["README.md", "CHANGELOG.md"],
      source_ref: "main",
      source_url_pattern: "#{@repo_url}/blob/main/elixir/%{path}#L%{line}"
    ]
  end
end
