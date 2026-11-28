{
  "targets": [
    {
      "target_name": "af_unix",
      "sources": ["native/windows-unix/af_unix.cc"],
      "conditions": [
        ["OS=='win'", {
          "libraries": ["ws2_32.lib"],
          "msvs_settings": {
            "VCCLCompilerTool": {
              "AdditionalOptions": ["/std:c++17"]
            }
          }
        }]
      ]
    },
    {
      "target_name": "af_unix_test_server",
      "type": "executable",
      "sources": ["tests/fixtures/windows-unix-server.cc"],
      "conditions": [
        ["OS=='win'", {
          "libraries": ["ws2_32.lib"],
          "msvs_settings": {
            "VCCLCompilerTool": {
              "AdditionalOptions": ["/std:c++17"]
            }
          }
        }]
      ]
    }
  ]
}
