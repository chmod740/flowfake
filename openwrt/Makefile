FLOWFAKE_PACKAGE_MAKEFILE:=$(realpath $(lastword $(MAKEFILE_LIST)))
FLOWFAKE_OPENWRT_DIR:=$(patsubst %/,%,$(dir $(FLOWFAKE_PACKAGE_MAKEFILE)))
FLOWFAKE_SOURCE_DIR:=$(realpath $(FLOWFAKE_OPENWRT_DIR)/..)

include $(TOPDIR)/rules.mk

PKG_NAME:=flowfake
PKG_VERSION:=0.3.0
PKG_RELEASE:=1

PKG_LICENSE:=GPL-3.0-or-later
PKG_LICENSE_FILES:=LICENSE
PKG_MAINTAINER:=FlowFake contributors

PKG_BUILD_DEPENDS:=golang/host
PKG_BUILD_PARALLEL:=1
PKG_USE_MIPS16:=0

GO_PKG:=github.com/chmod740/flowfake
GO_PKG_BUILD_PKG:=$(GO_PKG)/cmd/flowfaked
GO_PKG_LDFLAGS_X:=main.version=$(PKG_VERSION)-r$(PKG_RELEASE)
GO_PKG_INSTALL_BIN_PATH:=/usr/sbin

include $(INCLUDE_DIR)/package.mk
include ../../lang/golang/golang-package.mk

define Package/flowfake
  SECTION:=net
  CATEGORY:=Network
  SUBMENU:=Routing and Redirection
  TITLE:=Low-TTL TCP/UDP decoy packet injector
  URL:=https://github.com/chmod740/flowfake
  DEPENDS:=$(GO_ARCH_DEPENDS) +kmod-nfnetlink-queue +kmod-nft-queue \
	+nftables-json +jsonfilter +libubox +ubus +uci +iperf3
endef

define Package/flowfake/description
 FlowFake injects configurable, low-TTL TCP or UDP decoy packets before selected
 real traffic. It uses separate fail-open NFQUEUEs and an isolated nftables
 table. The package includes procd, UCI and diagnostic integrations.
endef

# This package is intended to be linked into an SDK as an external package:
#   package/feeds/local/flowfake -> /path/to/flowfake/openwrt
# The repository root is resolved from this Makefile before OpenWrt changes
# CURDIR. realpath also follows the external-feed symlink.
define Build/Prepare
	rm -rf $(PKG_BUILD_DIR)
	$(INSTALL_DIR) $(PKG_BUILD_DIR)
	$(CP) $(FLOWFAKE_SOURCE_DIR)/go.mod $(PKG_BUILD_DIR)/
	$(CP) $(FLOWFAKE_SOURCE_DIR)/go.sum $(PKG_BUILD_DIR)/
	$(CP) $(FLOWFAKE_SOURCE_DIR)/cmd $(PKG_BUILD_DIR)/
	$(CP) $(FLOWFAKE_SOURCE_DIR)/internal $(PKG_BUILD_DIR)/
	$(CP) $(FLOWFAKE_SOURCE_DIR)/LICENSE $(PKG_BUILD_DIR)/
	$(CP) $(FLOWFAKE_SOURCE_DIR)/NOTICE $(PKG_BUILD_DIR)/
	$(CP) $(FLOWFAKE_SOURCE_DIR)/THIRD_PARTY_NOTICES $(PKG_BUILD_DIR)/
endef

define Package/flowfake/conffiles
/etc/config/flowfake
endef

define Package/flowfake/install
	$(call GoPackage/Package/Install/Bin,$(1))
	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./files/etc/config/flowfake $(1)/etc/config/flowfake
	$(INSTALL_DIR) $(1)/etc/flowfake/payloads
	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/etc/init.d/flowfake $(1)/etc/init.d/flowfake
	$(INSTALL_DIR) $(1)/etc/hotplug.d/iface
	$(INSTALL_BIN) ./files/etc/hotplug.d/iface/95-flowfake \
		$(1)/etc/hotplug.d/iface/95-flowfake
	$(INSTALL_DIR) $(1)/etc/hotplug.d/firewall
	$(INSTALL_BIN) ./files/etc/hotplug.d/firewall/95-flowfake \
		$(1)/etc/hotplug.d/firewall/95-flowfake
	$(INSTALL_DIR) $(1)/usr/libexec
	$(INSTALL_BIN) ./files/usr/libexec/flowfake-config \
		$(1)/usr/libexec/flowfake-config
	$(INSTALL_BIN) ./files/usr/libexec/flowfake-firewall \
		$(1)/usr/libexec/flowfake-firewall
	$(INSTALL_BIN) ./files/usr/libexec/flowfake-status \
		$(1)/usr/libexec/flowfake-status
	$(INSTALL_BIN) ./files/usr/libexec/flowfake-logread \
		$(1)/usr/libexec/flowfake-logread
	$(INSTALL_BIN) ./files/usr/libexec/flowfake-ab \
		$(1)/usr/libexec/flowfake-ab
	$(INSTALL_DIR) $(1)/usr/share/licenses/flowfake
	$(INSTALL_DATA) $(FLOWFAKE_SOURCE_DIR)/LICENSE \
		$(1)/usr/share/licenses/flowfake/LICENSE
	$(INSTALL_DATA) $(FLOWFAKE_SOURCE_DIR)/NOTICE \
		$(1)/usr/share/licenses/flowfake/NOTICE
	$(INSTALL_DATA) $(FLOWFAKE_SOURCE_DIR)/THIRD_PARTY_NOTICES \
		$(1)/usr/share/licenses/flowfake/THIRD_PARTY_NOTICES
	$(INSTALL_DATA) $(FLOWFAKE_SOURCE_DIR)/LICENSES/Apache-2.0.txt \
		$(1)/usr/share/licenses/flowfake/Apache-2.0.txt
endef

define Package/flowfake/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	/etc/init.d/flowfake enable >/dev/null 2>&1 || true
}
exit 0
endef

define Package/flowfake/prerm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	/etc/init.d/flowfake stop >/dev/null 2>&1 || true
	/etc/init.d/flowfake disable >/dev/null 2>&1 || true
}
exit 0
endef

$(eval $(call GoBinPackage,flowfake))
$(eval $(call BuildPackage,flowfake))
