#pragma once

#include "CoByteSourceTextShadowNode.h"

#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>

namespace facebook::react {
using CoByteSourceTextComponentDescriptor =
    ConcreteComponentDescriptor<CoByteSourceTextShadowNode>;

void CoByteSourceTextSpec_registerComponentDescriptorsFromCodegen(
    std::shared_ptr<const ComponentDescriptorProviderRegistry> registry);
} // namespace facebook::react
