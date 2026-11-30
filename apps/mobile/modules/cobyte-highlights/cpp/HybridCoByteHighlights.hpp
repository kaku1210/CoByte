#pragma once

#include "HybridCoByteHighlightsSpec.hpp"

namespace margelo::nitro::cobytehighlights {

class HybridCoByteHighlights : public HybridCoByteHighlightsSpec {
public:
  HybridCoByteHighlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::cobytehighlights
